import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import { hiddenSubagentsChanged, type HiddenSubagentItem } from "../shared/hidden-subagents";
import type { Lifecycle } from "./lifecycle";

async function snapshot(paseo: PaseoApi, hostId: string, agentId: string, signal: AbortSignal) {
  const items = new Map<string, HiddenSubagentItem>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      filter: { includeBackground: true, includeArchived: false },
      page: { limit: 200, cursor }, signal, timeout: 8_000,
    });
    // 0.22.3 may finish an outstanding page even after cancellation.
    if (signal.aborted) return;
    for (const { agent } of entries) {
      const parentServer = agent.labels?.["paseo.parent-server-id"];
      if (agent.background !== true || agent.archivedAt || agent.internal ||
          agent.labels?.["paseo.parent-agent-id"] !== agentId ||
          (parentServer !== undefined && parentServer !== hostId)) continue;
      items.set(agent.id, {
        id: agent.id, workspaceId: agent.workspaceId ?? null, title: agent.title,
        status: agent.status, provider: agent.provider, model: agent.runtimeInfo?.model ?? agent.model,
        createdAt: agent.createdAt, pendingPermissionsCount: agent.pendingPermissions.length,
      });
    }
    if (!pageInfo.hasMore) break;
    cursor = pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor)) throw new Error("隐藏子任务分页游标无效。");
    cursors.add(cursor);
  } while (cursor);
  return [...items.values()].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
}

// Do not register agent.permission.before: Paseo 0.22.3 delays native permission
// notifications up to 20s whenever any plugin hooks agent.permission.before.
const hooks = [
  "agent.create.after", "agent.turn.before", "agent.turn.after",
  "agent.permission.after", "agent.close.after", "agent.archive.after",
] as const;

export function registerHiddenSubagents(server: PluginServerContext, life: Lifecycle) {
  const watchers = new Set<{ notify(agent: PluginHookAgent): void; stop(): void }>();
  const notify = async ({ agent }: { agent: PluginHookAgent }) => {
    if (agent.background) for (const watcher of watchers) watcher.notify(agent);
  };
  const removers = hooks.map(name => server.addHook(name, notify));
  life.signal.addEventListener("abort", () => {
    for (const remove of removers) remove();
    for (const watcher of watchers) watcher.stop();
  }, { once: true });

  server.handle(hiddenSubagentsChanged, async ({ hostId, agentId }, ctx) => {
    if (life.disposed || ctx.signal.aborted) return;
    const { self } = await life.track(ctx.paseo.hosts.list());
    if (life.disposed || ctx.signal.aborted || hostId !== self.serverId) return;

    const controller = new AbortController();
    const { signal } = controller;
    let cancelTimer: (() => void) | undefined;
    let previous: string | undefined;
    let knownIds = new Set<string>();
    let reading = false;
    let queued = false;
    let version = 0;

    function stop() {
      controller.abort();
      cancelTimer?.();
      watchers.delete(watcher);
      ctx.signal.removeEventListener("abort", stop);
    }
    async function refresh(initial = false) {
      if (signal.aborted) return;
      if (reading) { queued = true; return; }
      reading = true;
      const readVersion = version;
      try {
        const items = await snapshot(ctx.paseo, hostId, agentId, signal);
        if (!items || signal.aborted || queued || readVersion !== version) return;
        const json = JSON.stringify(items);
        if (previous === json) return;
        knownIds = new Set(items.map(item => item.id));
        try {
          await ctx.push({ items });
          previous = json;
        } catch (err) {
          stop();
          if (initial) throw err;
        }
      } catch (err) {
        if (initial && signal.aborted) throw err;
        // Keep the last complete snapshot. Only another lifecycle event retries.
        if (!signal.aborted) console.warn("隐藏子任务读取失败，等待下一次事件。");
      } finally {
        reading = false;
        if (queued && !signal.aborted) {
          queued = false;
          void life.track(refresh());
        }
      }
    }
    const watcher = {
      stop,
      notify(agent: PluginHookAgent) {
        // A close/archive event may arrive after the child has lost its parent label.
        if (agent.parentAgentId !== agentId && !knownIds.has(agent.id)) return;
        version++;
        cancelTimer?.();
        queued = false;
        cancelTimer = life.later(150, () => {
          cancelTimer = undefined;
          void life.track(refresh());
        });
      },
    };
    watchers.add(watcher);
    ctx.signal.addEventListener("abort", stop, { once: true });
    await life.track(refresh(true));
    return stop;
  });
}
