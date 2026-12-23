import type { PaseoAgent } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { deleteArchived, listArchived } from "../shared/archive";
import { hasActivity, history, validTimestamp } from "./agent-history";
import {
  agentHandleKeys, claimHandles, loadDeletedHandles, loadPendingDeletes, markPending,
  recordDeletedHandles, sameTarget, type PendingDelete,
} from "./deleted-handles";
import { assertActive, assertHost, withHostClient } from "./host-client";

type Target = Omit<PendingDelete, "keys">;
type Outcome = {
  state: "deleted" | "skipped" | "failed" | "unknown";
  message: string;
};
const skip = (message: string): Outcome => ({ state: "skipped", message });
const busyHosts = new Set<string>();

export function canDelete(agent: PaseoAgent, target: Target) {
  return agent.id === target.id && !agent.internal && !!agent.provider &&
    validTimestamp(agent.archivedAt) && agent.archivedAt === target.archivedAt &&
    ["closed", "idle", "error"].includes(agent.status) && !hasActivity(agent);
}

// 0.22.3 CLI's agentIds are the IDs passed to deleteAgent after it resolves.
// deleteAgent itself awaits an agent_deleted matching its requestId. Check
// that very reply's full ID too. Only one deletion may own this socket.
export async function deleteWithReceipt(client: DaemonClientCore, id: string, signal: AbortSignal) {
  let replies = 0;
  let confirmed = false;
  const unsubscribe = client.subscribeRawMessages(message => {
    if (message.type !== "agent_deleted") return;
    replies++;
    confirmed = message.payload.agentId === id && !!message.payload.requestId?.trim();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  try {
    assertActive(signal);
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(new Error("未收到删除回执。"));
      timer = setTimeout(abort, 10_000);
      signal.addEventListener("abort", abort, { once: true });
    });
    await Promise.race([client.deleteAgent(id), interrupted]);
    if (replies !== 1 || !confirmed) throw new Error("删除回执不匹配。");
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    unsubscribe();
  }
}

export async function deleteOne(
  client: DaemonClientCore,
  target: Target,
  signal: AbortSignal,
  invalidate: () => void,
  checkPolicy?: () => Promise<boolean>,
  deadline = Infinity,
): Promise<Outcome> {
  const { hostId, id } = target;
  if (busyHosts.has(hostId)) return skip("本机已有删除任务，已跳过。");
  busyHosts.add(hostId);
  let release: (() => void) | undefined;
  let submitted = false;
  let reserved: PendingDelete | undefined;
  let acknowledged = false;
  try {
    assertActive(signal);
    assertHost(client, hostId);
    if (!validTimestamp(target.archivedAt)) return skip("归档时间无效。");
    const prior = (await loadPendingDeletes()).find(p => sameTarget(p, target));
    if (prior && checkPolicy) return skip("上次删除结果未知，请人工核实。");
    const first = await client.fetchAgent({ agentId: id, timeout: 3_000 });
    if (!first || !canDelete(first.agent, target)) return skip("目标不可见、归档已变化或存在活动任务。");
    const keys = agentHandleKeys(first.agent);
    release = claimHandles(keys);
    if (!release) return skip("同一来源会话正在操作。");
    // Fail closed on unreadable records. Persist intent before sending, so
    // a crash, unload or lost acknowledgement cannot cause an automatic retry.
    await loadDeletedHandles();
    const row = { ...target, keys };
    await markPending(row, true, signal);
    if (!prior) reserved = row;
    const fresh = await client.fetchAgent({ agentId: id, timeout: 3_000 });
    if (!fresh || !canDelete(fresh.agent, target) || first.agent.provider !== fresh.agent.provider ||
        JSON.stringify(keys) !== JSON.stringify(agentHandleKeys(fresh.agent))) {
      return skip("目标或来源已变化，已取消删除。");
    }
    if (checkPolicy && !await checkPolicy()) return skip("自动清理策略已变化。");
    assertActive(signal);
    assertHost(client, hostId);
    if (Date.now() >= deadline) return skip("主机核验耗时过长，请刷新后核实。");
    submitted = true;
    await deleteWithReceipt(client, id, signal);
    assertActive(signal);
    assertHost(client, hostId);
    const after = await client.fetchAgent({ agentId: id, timeout: 3_000 });
    assertHost(client, hostId);
    if (after !== null) throw new Error("删后核验未通过。");
    acknowledged = true;
    await recordDeletedHandles(keys, signal);
    await markPending(row, false, signal);
    return { state: "deleted", message: "" };
  } catch (error) {
    if (acknowledged) return { state: "deleted", message: "已删除，但来源记录未完成保存，已保留待核实记录。" };
    if (submitted) return { state: "unknown", message: "删除结果未知，已停止后续提交。请刷新后人工核实。" };
    return { state: "failed", message: error instanceof Error ? error.message : "删除前核验失败。" };
  } finally {
    if (reserved && !submitted && !signal.aborted) {
      await markPending(reserved, false, signal).catch(() => {
        console.warn("无法撤销删除预登记，将保留记录以阻止自动重试。");
      });
    }
    if (submitted) invalidate();
    release?.();
    busyHosts.delete(hostId);
  }
}

export async function archivedRows(client: DaemonClientCore, signal: AbortSignal) {
  const rows = await history(client, "archived", signal);
  return rows.flatMap(agent => !agent.internal && agent.archivedAt
    ? [{ id: agent.id, title: agent.title || "未命名会话", archivedAt: agent.archivedAt }]
    : []).sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
}

export function registerArchiveDeletion(server: PluginServerContext, signal: AbortSignal, invalidate: () => void) {
  server.handle(listArchived, (_, context) => withHostClient(context, async client => ({
    sessions: await archivedRows(client, signal),
  })));
  server.handle(deleteArchived, async ({ hostId, sessions }, context) => {
    const result: RpcOutput<typeof deleteArchived> = { deletedIds: [], skipped: [], failed: [], unknown: [], warnings: [] };
    const { id, archivedAt } = sessions[0];
    const deadline = Date.now() + 15_000;
    try {
      const { state, message } = await withHostClient(context,
        client => deleteOne(client, { hostId, id, archivedAt }, signal, invalidate, undefined, deadline), hostId);
      if (state === "deleted") {
        result.deletedIds.push(id);
        if (message) result.warnings.push({ id, message });
      } else result[state].push({ id, message });
    } catch {
      result.failed.push({ id, message: "未通过主机核验，未提交删除。" });
    }
    return result;
  });
}
