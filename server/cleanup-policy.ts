import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { join } from "node:path";
import { z } from "zod";
import { getWorkflowSettings, updateWorkflowSettings, workflowSettingsSchema, type WorkflowSettings } from "../shared/workflow";
import { history, validTimestamp } from "./agent-history";
import { canDelete, deleteOne } from "./archive-delete";
import { readJson, replaceJson, serialFile } from "./atomic-json";
import { loadPendingDeletes, sameTarget } from "./deleted-handles";
import { assertActive, assertHost, currentHost, hostPool, paseoHome } from "./host-client";
import type { Lifecycle } from "./lifecycle";

const policySchema = workflowSettingsSchema.omit({ expiredArchivedCount: true, expiredCountStatus: true }).extend({
  lastAutoCleanAt: z.string().nullable().default(null),
  lastAutoCleanSummary: z.string().nullable().default(null),
  policyVersion: z.number().int().min(0).default(0),
  authorizedHostId: z.string().min(1).nullable().default(null),
}).strict();
type Policy = z.infer<typeof policySchema>;
const defaults: Policy = {
  autoOpenSubagentTab: true, autoCleanArchivedEnabled: false, autoCleanArchivedDays: 15,
  authorizedHostId: null, policyVersion: 0, lastAutoCleanAt: null, lastAutoCleanSummary: null,
};
const file = () => join(paseoHome(), "archive-cleaner-settings.json");

async function readPolicy(path: string): Promise<Policy> {
  try {
    const data = await readJson(path);
    if (data === undefined) return { ...defaults };
    const policy = policySchema.parse(data);
    if (policy.autoCleanArchivedEnabled && !policy.authorizedHostId) {
      // Legacy settings lack a verified host. Only explicit opt-in can bind one.
      policy.autoCleanArchivedEnabled = false;
      policy.lastAutoCleanSummary = "请在当前主机上重新启用自动清理以确认授权。";
    }
    return policy;
  } catch {
    throw new Error("自动清理设置损坏或不可读，已停止清理。请检查 archive-cleaner-settings.json。");
  }
}

export function loadPolicy() {
  const path = file();
  return serialFile(path, () => readPolicy(path));
}

export function updatePolicy(patch: RpcInput<typeof updateWorkflowSettings>, signal: AbortSignal) {
  const path = file();
  return serialFile(path, async () => {
    const old = await readPolicy(path);
    const { hostId, ...changes } = patch;
    const enabled = changes.autoCleanArchivedEnabled ?? old.autoCleanArchivedEnabled;
    if (enabled && changes.autoCleanArchivedEnabled !== true && old.authorizedHostId !== hostId) {
      throw new Error("自动清理授权主机已改变，请先重新确认。");
    }
    const next = policySchema.parse({
      ...old, ...changes, authorizedHostId: enabled ? hostId : null,
      policyVersion: old.policyVersion + 1,
    });
    await replaceJson(path, next, signal);
    return next;
  });
}

function matches(a: Policy, b: Policy) {
  return a.autoCleanArchivedEnabled && b.autoCleanArchivedEnabled && !!a.authorizedHostId &&
    a.authorizedHostId === b.authorizedHostId && a.policyVersion === b.policyVersion &&
    a.autoCleanArchivedDays === b.autoCleanArchivedDays;
}

async function summarize(policy: Policy, summary: string, signal: AbortSignal) {
  const path = file();
  await serialFile(path, async () => {
    const fresh = await readPolicy(path);
    if (!matches(policy, fresh)) return;
    await replaceJson(path, { ...fresh, lastAutoCleanAt: new Date().toISOString(), lastAutoCleanSummary: summary }, signal);
  });
}

function expired(at: unknown, days: number): at is string {
  return validTimestamp(at) && Date.parse(at) <= Date.now() - days * 86_400_000;
}

export async function cleanPass(client: DaemonClientCore, policy: Policy, signal: AbortSignal, invalidate: () => void) {
  const hostId = policy.authorizedHostId;
  if (!hostId || !policy.autoCleanArchivedEnabled) return;
  assertHost(client, hostId);
  const [rows, pending] = await Promise.all([history(client, "archived", signal), loadPendingDeletes()]);
  const days = policy.autoCleanArchivedDays;
  const totals = { deleted: 0, skipped: 0, failed: 0, unknown: 0 };
  const notes: string[] = [];
  let attempted = 0;
  for (const agent of rows) {
    assertActive(signal);
    if (attempted === 20) break;
    if (!expired(agent.archivedAt, days) || agent.internal) continue;
    const target = { id: agent.id, archivedAt: agent.archivedAt, hostId };
    if (!canDelete(agent, target) || pending.some(p => sameTarget(p, target))) {
      totals.skipped++;
      continue;
    }
    const check = async () => {
      const latest = await loadPolicy();
      return !signal.aborted && matches(policy, latest) && expired(target.archivedAt, latest.autoCleanArchivedDays);
    };
    if (!await check()) return;
    attempted++;
    const outcome = await deleteOne(client, target, signal, invalidate, check);
    totals[outcome.state]++;
    if (outcome.state === "unknown" || outcome.state === "failed" || (outcome.state === "deleted" && outcome.message)) {
      notes.push(outcome.message);
      break;
    }
  }
  await summarize(policy, [
    `超 ${days} 天归档已删除 ${totals.deleted} 条，跳过 ${totals.skipped} 条，失败 ${totals.failed} 条，未知 ${totals.unknown} 条`,
    ...notes,
  ].join("。"), signal);
}

type Count = Pick<WorkflowSettings, "expiredArchivedCount" | "expiredCountStatus">;

export function registerPolicy(server: PluginServerContext, life: Lifecycle, invalidateImports: () => void) {
  const { signal } = life;
  let count: { key: string; until: number; value: Promise<Count> } | undefined;
  const invalidate = () => { count = undefined; invalidateImports(); };
  let cancel: (() => void) | undefined;
  let running = false;
  let restart = false;
  function schedule(delay = 60_000) {
    if (signal.aborted) return;
    if (running) { restart = true; return; }
    cancel?.();
    cancel = life.later(delay, () => { void life.track(run()); });
  }
  async function run() {
    if (signal.aborted || running) return;
    running = true;
    try {
      const policy = await loadPolicy();
      if (!policy.autoCleanArchivedEnabled || !policy.authorizedHostId || signal.aborted) return;
      try {
        await hostPool.run(policy.authorizedHostId, client => cleanPass(client, policy, signal, invalidate));
      } catch {
        if (!signal.aborted) await summarize(policy, "清理未完成，请核实主机连接、策略及删除记录。", signal);
      }
    } catch (error) {
      if (!signal.aborted) console.warn(error instanceof Error ? error.message : "自动清理失败。");
    } finally {
      running = false;
      if (!signal.aborted) schedule(restart ? 60_000 : 6 * 60 * 60 * 1000);
      restart = false;
    }
  }
  schedule();

  function present(policy: Policy, hostId: string, counts: Count): WorkflowSettings {
    const { policyVersion, authorizedHostId, ...publicSettings } = policy;
    if (authorizedHostId && authorizedHostId !== hostId) {
      publicSettings.autoCleanArchivedEnabled = false;
      publicSettings.lastAutoCleanSummary = "当前主机未获自动清理授权。";
    }
    return { ...publicSettings, ...counts };
  }
  server.handle(getWorkflowSettings, async ({ refresh }, context) => {
    const [policy, hostId] = await Promise.all([loadPolicy(), currentHost(context)]);
    const days = policy.autoCleanArchivedDays;
    const key = JSON.stringify([hostId, days]);
    if (refresh || !count || count.key !== key || count.until < Date.now()) {
      const value = hostPool.run(hostId, async client => {
        const rows = await history(client, "archived", signal);
        const total = rows.filter(a => !a.internal && expired(a.archivedAt, days)).length;
        return { expiredArchivedCount: total, expiredCountStatus: "ok" } as const;
      }).catch(() => ({ expiredArchivedCount: 0, expiredCountStatus: "error" } as const));
      count = { key, until: Date.now() + 15_000, value };
    }
    const current = count;
    const counts = await current.value;
    const latest = await loadPolicy();
    if (current !== count || latest.autoCleanArchivedDays !== days) {
      return present(latest, hostId, { expiredCountStatus: "error", expiredArchivedCount: 0 });
    }
    return present(latest, hostId, counts);
  });
  server.handle(updateWorkflowSettings, async (patch, context) => {
    const hostId = await currentHost(context, patch.hostId);
    const next = await updatePolicy(patch, signal);
    count = undefined;
    if (patch.autoCleanArchivedEnabled) schedule();
    // The client refetches the count independently after a settings write.
    return present(next, hostId, { expiredArchivedCount: 0 });
  });
  return invalidate;
}
