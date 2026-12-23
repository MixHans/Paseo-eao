import type { PaseoAgent } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import { assertActive } from "./host-client";
import { archiveInstant } from "../shared/archive";

export function validTimestamp(t: unknown): t is string {
  return typeof t === "string" && archiveInstant.safeParse(t).success && Date.parse(t) <= Date.now();
}

export function hasActivity(agent: PaseoAgent) {
  const work = agent.backgroundWork;
  return !!(agent.activeTurn || agent.nextTurnPending ||
    !Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length ||
    agent.waitingOn || agent.localWaitingOn || work?.count || work?.runningCount || work?.heartbeatCount);
}

// The regular directory omits unavailable providers. Do not use it to prove
// that a provider handle or a child no longer exists.
export async function history(
  client: DaemonClientCore,
  scope: "all" | "archived" | "active",
  signal: AbortSignal,
): Promise<PaseoAgent[]> {
  const agents: PaseoAgent[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    assertActive(signal);
    const page = await client.fetchAgentHistory({
      filter: {
        includeBackground: true, includeInternal: scope === "active",
        includeArchived: scope !== "active", archivedOnly: scope === "archived",
      },
      page: { limit: 200, cursor },
    });
    assertActive(signal);
    for (const { agent } of page.entries) {
      if (!agent.id || seen.has(agent.id)) throw new Error("历史分页已变化，请刷新。");
      seen.add(agent.id);
      if (scope === "active" ? !agent.archivedAt : scope === "all" || !!agent.archivedAt) agents.push(agent);
    }
    const next = page.pageInfo.nextCursor;
    if (typeof page.pageInfo.hasMore !== "boolean" || (page.pageInfo.hasMore && !next) || (next && cursors.has(next))) throw new Error("历史分页不完整。");
    if (next) cursors.add(next);
    cursor = next ?? undefined;
  } while (cursor);
  return agents;
}
