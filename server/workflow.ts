import type { PaseoAgent } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import type { z } from "zod";
import {
  archiveAgentSafely, batchArchiveAgents, inspectAgentRelation, listUnarchivedCandidates,
  subagentCreated, type AgentRelation,
} from "../shared/workflow";
import { hasActivity, history, validTimestamp } from "./agent-history";
import { loadPolicy } from "./cleanup-policy";
import { assertActive, assertHost, currentHost, withHostClient } from "./host-client";
import type { Lifecycle } from "./lifecycle";

type Target = RpcInput<typeof inspectAgentRelation>;
type Event = z.infer<typeof subagentCreated.event>;
const parentId = (a: PaseoAgent) => a.labels?.["paseo.parent-agent-id"]?.trim() || null;
const parentServer = (a: PaseoAgent) => a.labels?.["paseo.parent-server-id"]?.trim() || null;
const running = (a: PaseoAgent) => !["closed", "idle", "error"].includes(a.status) || hasActivity(a);
const safe = (a: PaseoAgent) => !a.background && !a.internal && !a.archivedAt &&
  (a.status === "closed" || a.status === "idle") && !hasActivity(a);

// Host 0.22.3 cascades by parent agent ID alone, including nested children.
// Parent server identity therefore contributes to confirmation, never exclusion.
export function describeRelation(hostId: string, agent: PaseoAgent, active: PaseoAgent[]): AgentRelation {
  const byParent = new Map<string, PaseoAgent[]>();
  for (const a of active) {
    const parent = parentId(a);
    if (!parent || a.archivedAt) continue;
    const children = byParent.get(parent) ?? [];
    children.push(a);
    byParent.set(parent, children);
  }
  const family = new Map([[agent.id, agent]]);
  for (const row of family.values()) {
    for (const child of byParent.get(row.id) ?? []) if (!family.has(child.id)) family.set(child.id, child);
  }
  const all = [...family.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const stamp = all.map(a => [
    a.id, a.workspaceId ?? null, parentServer(a), parentId(a), a.status, running(a),
    a.activeTurn?.turnId ?? null, a.nextTurnPending ?? false, a.pendingPermissions?.length ?? null,
    a.waitingOn ?? 0, a.localWaitingOn ?? 0, a.backgroundWork?.count ?? 0,
  ]);
  const children = all.filter(a => a.id !== agent.id);
  return {
    agentId: agent.id, title: agent.title || "未命名会话", status: agent.status,
    hasParent: !!parentId(agent), parentAgentId: parentId(agent), parentServerId: parentServer(agent),
    childCount: children.length, childTitles: children.slice(0, 10).map(a => a.title || a.id.slice(0, 8)),
    isRunning: all.some(running),
    relationStamp: createHash("sha256").update(JSON.stringify([hostId, agent.id, stamp])).digest("hex"),
  };
}

async function inspect(client: DaemonClientCore, target: Target, signal: AbortSignal) {
  const active = await history(client, "active", signal);
  const snapshot = await client.fetchAgent({ agentId: target.agentId, timeout: 4_000 });
  const agent = snapshot?.agent;
  if (!agent || agent.id !== target.agentId || agent.workspaceId !== target.workspaceId ||
      agent.archivedAt || agent.internal || agent.background) throw new Error("会话、工作区或归档状态已变化。");
  assertHost(client, target.hostId);
  assertActive(signal);
  return { relation: describeRelation(target.hostId, agent, active), agent };
}

const archiving = new Set<string>();
type ArchiveResult = RpcOutput<typeof archiveAgentSafely> & { skipped?: boolean };

async function archive(
  client: DaemonClientCore, context: PluginHandlerContext, target: Target, signal: AbortSignal,
  invalidate: () => void, deadline: number, confirmation?: RpcInput<typeof archiveAgentSafely>,
): Promise<ArchiveResult> {
  const key = JSON.stringify([target.hostId, target.agentId]);
  if (archiving.has(key)) return { ok: false, skipped: true, error: "此会话正在归档。" };
  archiving.add(key);
  let submitted = false;
  try {
    const { relation, agent } = await inspect(client, target, signal);
    if (confirmation) {
      if (confirmation.relationStamp !== relation.relationStamp ||
          (relation.isRunning && confirmation.allowRunning !== true)) {
        return { ok: false, needsReconfirm: true, relation };
      }
    } else if (!safe(agent) || relation.hasParent || relation.childCount) {
      return { ok: false, skipped: true, error: "会话存在活动、等待或父子关系，已跳过。" };
    }
    if (Date.now() >= deadline) return { ok: false, skipped: true, error: "归档核验超时，请刷新重试。" };
    const ref = context.paseo.agents.ref(target.agentId);
    assertActive(signal);
    assertHost(client, target.hostId);
    submitted = true;
    const receipt = await ref.archive();
    if (!validTimestamp(receipt?.archivedAt)) throw new Error("归档回执无效。");
    return { ok: true };
  } catch (error) {
    if (submitted) return { ok: false, unknown: true, error: "归档结果未知，请刷新后核实。" };
    return { ok: false, skipped: true, error: error instanceof Error ? error.message : "归档前复核失败。" };
  } finally {
    archiving.delete(key);
    if (submitted) invalidate();
  }
}

export function registerWorkflowTools(server: PluginServerContext, life: Lifecycle, invalidate: () => void) {
  const { signal } = life;
  const subscribers = new Set<(event: Event) => void>();
  server.handle(subagentCreated, (_, ctx) => {
    const push = (event: Event) => {
      if (signal.aborted || ctx.signal.aborted) return;
      try { void life.track(ctx.push(event)).catch(() => subscribers.delete(push)); }
      catch { subscribers.delete(push); }
    };
    subscribers.add(push);
    return () => { subscribers.delete(push); };
  });
  const removeCreateHook = server.addHook("agent.create.after", async ({ agent }, context) => {
    if (!subscribers.size || signal.aborted || !agent.parentAgentId || agent.background || !agent.workspaceId) return;
    const [hostId, snap] = await Promise.all([currentHost(context), context.paseo.agents.ref(agent.id).refresh()]);
    const fresh = snap?.agent;
    if (!fresh || fresh.id !== agent.id || fresh.archivedAt || fresh.background || fresh.internal ||
        fresh.workspaceId !== agent.workspaceId || parentId(fresh) !== agent.parentAgentId) return;
    const parentServerId = parentServer(fresh);
    if (parentServerId && parentServerId !== hostId) return;
    if (!(await loadPolicy()).autoOpenSubagentTab || signal.aborted || context.signal.aborted) return;
    const event = {
      hostId, agentId: fresh.id, workspaceId: agent.workspaceId, parentServerId,
      parentAgentId: agent.parentAgentId, title: fresh.title ?? null,
    };
    for (const push of subscribers) push(event);
  });

  server.handle(inspectAgentRelation, (input, context) => withHostClient(context,
    async client => (await inspect(client, input, signal)).relation, input.hostId));
  server.handle(archiveAgentSafely, (input, context) => {
    const deadline = Date.now() + 20_000;
    return withHostClient(context, client => archive(client, context, input, signal, invalidate, deadline, input), input.hostId);
  });
  server.handle(listUnarchivedCandidates, (_, context) => withHostClient(context, async client => {
    const active = await history(client, "active", signal);
    const parents = new Set(active.map(parentId));
    const candidates = active.filter(safe).map(a => ({
      id: a.id, workspaceId: a.workspaceId ?? null,
      title: a.title || "未命名会话", status: a.status, updatedAt: a.updatedAt || "",
      hasParent: !!parentId(a), hasChildren: parents.has(a.id),
    })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { candidates, workspaceIds: [...new Set(candidates.flatMap(a => a.workspaceId ? [a.workspaceId] : []))] };
  }));

  server.handle(batchArchiveAgents, ({ hostId, targets }, context) => {
    const deadline = Date.now() + 20_000;
    return withHostClient(context, async client => {
      const result: RpcOutput<typeof batchArchiveAgents> = { archivedIds: [], skipped: [], failed: [], unknown: [] };
      for (const { id, workspaceId } of targets) {
        if (signal.aborted || !workspaceId || Date.now() >= deadline) {
          result.skipped.push({ id, message: "工作区或本批次已失效，未提交。" });
          continue;
        }
        const item = await archive(client, context, { hostId, workspaceId, agentId: id }, signal, invalidate, deadline);
        if (item.ok) result.archivedIds.push(id);
        else {
          const kind = item.unknown ? "unknown" : item.skipped ? "skipped" : "failed";
          result[kind].push({ id, message: item.error || "归档失败。" });
          if (item.unknown) break;
        }
      }
      return result;
    }, hostId);
  });
  return () => { removeCreateHook(); subscribers.clear(); };
}
