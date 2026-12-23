import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHmac, randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { importSession, listImportable, type ImportCandidate, type ImportProject } from "../shared/import";
import { history } from "./agent-history";
import { agentHandleKeys, claimHandles, loadDeletedHandles, makeHandleKey } from "./deleted-handles";
import { assertActive, assertHost, withHostClient } from "./host-client";

type Request = RpcInput<typeof importSession>;
type Source = Awaited<ReturnType<DaemonClientCore["fetchRecentProviderSessions"]>>["entries"][number];
const signingKey = randomBytes(32);

// Decode provider file URIs and Windows URI paths only. An ordinary path
// containing literal percent signs must survive unchanged.
export function normalizeProviderCwd(raw: string) {
  if (/^file:\/\//i.test(raw)) return fileURLToPath(raw);
  if (process.platform === "win32" && /^\/[a-z]:[\\/]/i.test(raw)) {
    return raw.slice(1).replace(/(%[0-9a-f]{2})+/gi, seq => {
      try { return decodeURIComponent(seq); } catch { return seq; }
    }).replace(/\//g, "\\");
  }
  return raw;
}

function keyOf(directory: string) {
  return process.platform === "win32" ? directory.toLowerCase() : directory;
}

export async function verifiedDirectory(input: string) {
  if (!path.isAbsolute(input) || input.includes("\0") ||
      (process.platform === "win32" && !/^(?:[a-z]:[\\/]|[\\/]{2}[^?./\\])/i.test(input))) {
    throw new Error("来源目录必须是完整绝对路径。");
  }
  const actual = await realpath(input);
  if (!(await stat(actual)).isDirectory()) throw new Error("来源路径不是目录。");
  return actual;
}

async function bounded<T, R>(items: T[], run: (item: T) => Promise<R>) {
  const result: R[] = [];
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, 6) }, async () => {
    while (index < items.length) {
      const i = index++;
      result[i] = await run(items[i]);
    }
  }));
  return result;
}

async function knownHandles(client: DaemonClientCore, signal: AbortSignal) {
  const [agents, deleted] = await Promise.all([history(client, "all", signal), loadDeletedHandles()]);
  return new Set([...deleted, ...agents.flatMap(agentHandleKeys)]);
}

async function readPlacements(client: DaemonClientCore, signal: AbortSignal, strict: boolean) {
  const { projects } = await client.listProjects();
  const owners = new Map(projects.map(p => [p.projectId, p]));
  const dirs = new Map<string, Promise<string | undefined>>();
  function directoryKey(directory: string) {
    let entry = dirs.get(directory);
    if (!entry) {
      entry = verifiedDirectory(directory).then(keyOf).catch(error => {
        if (!strict) return keyOf(path.resolve(directory)); // grouping for display only
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      dirs.set(directory, entry);
    }
    return entry;
  }
  const roots = new Map<string, string>();
  const workspaces = new Map<string, { id: string; projectId: string | null; createdAt?: string }>();
  const projectKeys = await bounded(projects, p => directoryKey(p.projectRootPath));
  projects.forEach((p, i) => {
    const key = projectKeys[i];
    if (key) roots.set(key, p.projectId);
  });
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    assertActive(signal);
    const page = await client.fetchWorkspaces({ page: { limit: 200, cursor } });
    const rows = page.entries.filter(w => !w.background && !w.internal && !w.archivingAt);
    const keys = await bounded(rows, w => directoryKey(w.workspaceDirectory));
    rows.forEach((w, i) => {
      const key = keys[i];
      if (!key) return;
      const previous = workspaces.get(key);
      if (!previous || (w.createdAt ?? "") < (previous.createdAt ?? "") ||
          (w.createdAt === previous.createdAt && w.id < previous.id)) {
        workspaces.set(key, { id: w.id, projectId: w.projectId, createdAt: w.createdAt });
      }
    });
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (typeof page.pageInfo.hasMore !== "boolean" || (page.pageInfo.hasMore && !cursor) || (cursor && cursors.has(cursor))) throw new Error("工作区分页不完整。");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  // A worktree can be outside the project root. Prefer the longest ancestor.
  for (const [key, w] of workspaces) if (w.projectId) roots.set(key, w.projectId);
  const parents = [...roots.keys()].sort((a, b) => b.length - a.length);
  return async (cwd: string) => {
    const key = await directoryKey(cwd);
    if (!key) throw new Error("来源目录不存在。");
    const root = parents.find(p => p === key || key.startsWith(p.endsWith(path.sep) ? p : p + path.sep));
    const workspace = workspaces.get(key);
    const projectId = workspace ? workspace.projectId : (root && roots.get(root));
    const owner = projectId ? owners.get(projectId) : undefined;
    if (strict && projectId && !owner) throw new Error("目标工作区的项目已不可用。");
    return { key, owner, workspace, nested: !!root && root !== key };
  };
}
type Placement = Awaited<ReturnType<Awaited<ReturnType<typeof readPlacements>>>>;

function eligible(e: Source) {
  return !!e.cwd && !!e.providerHandleId && !/<paseo-message\b/i.test(`${e.title ?? ""}\n${e.firstPromptPreview ?? ""}`);
}

// The signed discovery proof survives searches and paging, but is valid only
// for the exact provider record, host, real path, project and old workspace.
function token(hostId: string, e: Source, place: Placement, workspaceId: string | null, query?: string) {
  return createHmac("sha256", signingKey).update(JSON.stringify([
    hostId, e.providerId, e.providerHandleId, e.cwd, place.key, place.owner?.projectId ?? null, workspaceId, query ?? "",
  ])).digest("hex");
}

async function indexes(client: DaemonClientCore, signal: AbortSignal) {
  const [known, placement] = await Promise.all([knownHandles(client, signal), readPlacements(client, signal, false)]);
  return { known, placement };
}
type Indexes = Awaited<ReturnType<typeof indexes>>;

export async function discover(
  client: DaemonClientCore, hostId: string, input: RpcInput<typeof listImportable>,
  signal: AbortSignal, index = indexes(client, signal),
) {
  const [snapshot, { known: initial, placement }] = await Promise.all([client.getProvidersSnapshot(), index]);
  const known = new Set(initial);
  const providers = snapshot.entries.filter(p => p.enabled && p.status === "ready");
  const query = input.query?.trim() || undefined;
  const pages = await bounded(providers, async p => {
    assertActive(signal);
    try {
      return await client.fetchRecentProviderSessions({ providers: [p.provider], query, limit: input.limit });
    } catch { return undefined; }
  });
  const errors: string[] = [];
  const sources: Source[] = [];
  let hasMore = false;
  for (const [i, page] of pages.entries()) {
    const provider = providers[i];
    if (!page) { errors.push(provider.label + "：无法读取来源会话。"); continue; }
    for (const error of page.providerErrors ?? []) errors.push(provider.label + "：" + error.message);
    hasMore ||= page.entries.length >= input.limit;
    for (const e of page.entries) {
      const key = makeHandleKey(e.providerId, e.providerHandleId);
      if (!eligible(e) || e.providerId !== provider.provider || known.has(key)) continue;
      sources.push(e);
      known.add(key);
    }
  }
  sources.sort((a,b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  const groups = new Map<string, ImportProject>();
  const entries = await bounded(sources, async e => {
    assertActive(signal);
    try {
      const cwd = normalizeProviderCwd(e.cwd);
      const place = await placement(cwd);
      const workspaceId = place.workspace?.id ?? null;
      const row: ImportCandidate = {
        providerId: e.providerId, providerLabel: e.providerLabel, handle: e.providerHandleId,
        cwd, workspaceId, updatedAt: e.lastActivityAt, sourceQuery: query,
        title: e.title?.trim() || e.firstPromptPreview?.trim() || "未命名会话",
        discoveryToken: token(hostId, e, place, workspaceId, query),
      };
      return { row, place };
    } catch { errors.push(e.providerLabel + "：来源目录无效。"); }
  });
  for (const entry of entries) {
    if (!entry) continue;
    const { row, place: { key, owner } } = entry;
    const id = owner ? owner.projectId : "directory:" + key;
    const group: ImportProject = groups.get(id) ?? {
      id, title: owner?.projectCustomName || owner?.projectDisplayName ||
        `未注册目录 · ${path.basename(row.cwd) || row.cwd}`,
      directory: owner?.projectRootPath ?? row.cwd, sessions: [],
    };
    group.sessions.push(row);
    groups.set(id, group);
  }
  return { groups: [...groups.values()], hasMore, errors };
}

async function recheck(client: DaemonClientCore, row: Request, signal: AbortSignal, created?: string) {
  const { providerId, handle, sourceQuery } = row;
  assertActive(signal);
  const snapshot = await client.getProvidersSnapshot();
  if (!snapshot.entries.some(p => p.provider === providerId && p.enabled && p.status === "ready")) {
    throw new Error("来源已不可用。");
  }
  assertActive(signal);
  const [page, placement] = await Promise.all([
    client.fetchRecentProviderSessions({ providers: [providerId], query: sourceQuery, limit: 200 }),
    readPlacements(client, signal, true),
  ]);
  const candidates = page.entries.filter(e => e.providerId === providerId && e.providerHandleId === handle);
  const entry = candidates[0];
  if (page.providerErrors?.length || candidates.length !== 1 || !eligible(entry) || normalizeProviderCwd(entry.cwd) !== row.cwd) {
    throw new Error("来源会话或原始目录已变化，请刷新。");
  }
  const place = await placement(row.cwd);
  if ((place.workspace?.id ?? null) !== (created ?? row.workspaceId) ||
      token(row.hostId, entry, place, row.workspaceId, sourceQuery) !== row.discoveryToken) {
    throw new Error("目录、项目或工作区归属已变化，请重新勾选。");
  }
  // Native import can restore archives. Never use a cached index here.
  if ((await knownHandles(client, signal)).has(makeHandleKey(providerId, handle))) {
    throw new Error("此会话已在 Paseo 中（含归档）或存在删除记录。");
  }
  const cwd = await verifiedDirectory(row.cwd);
  if (keyOf(cwd) !== place.key) throw new Error("来源目录发生变化。");
  assertHost(client, row.hostId);
  assertActive(signal);
  return { ...place, cwd };
}

export async function importOne(
  client: DaemonClientCore, row: Request, signal: AbortSignal, invalidate: () => void, deadline = Infinity,
):
  Promise<RpcOutput<typeof importSession>> {
  const release = claimHandles([makeHandleKey(row.providerId, row.handle)]);
  if (!release) return { agentId: null, error: "同一来源会话正在操作。" };
  let submitted = false;
  let created: string | undefined;
  try {
    let place = await recheck(client, row, signal);
    if (Date.now() >= deadline) throw new Error("来源核验已超时，请重新提交。");
    if (!row.workspaceId && place.owner && place.nested) {
      assertActive(signal);
      submitted = true;
      const result = await client.createWorkspace({
        source: { kind: "directory", projectId: place.owner.projectId, path: place.cwd },
      });
      if (result.error && !result.workspace) return { agentId: null, error: result.error };
      if (!result.workspace?.id || result.error) throw new Error("工作区创建结果未知。");
      created = result.workspace.id;
      submitted = false;
      place = await recheck(client, row, signal, created);
    }
    if (Date.now() >= deadline) throw new Error("工作区核验已超时，请重新提交。");
    const workspaceId = created ?? row.workspaceId;
    assertActive(signal);
    assertHost(client, row.hostId);
    submitted = true;
    const agent = await client.importAgent({
      providerId: row.providerId, providerHandleId: row.handle, cwd: place.cwd,
      // A targetless native import could restore an archived workspace here.
      ...(workspaceId ? { workspaceId } : { newWorkspace: true }),
    });
    if (!agent.id || agent.provider !== row.providerId || agent.archivedAt ||
        (workspaceId && workspaceId !== agent.workspaceId)) throw new Error("导入回执不匹配。");
    return { agentId: agent.id };
  } catch (error) {
    const prefix = created ? "已创建项目工作区。" : "";
    if (submitted) return { agentId: null, unknown: true, error: prefix + "提交结果未知，已停止导入，请人工核实。" };
    return { agentId: null, error: prefix + (error instanceof Error ? error.message : "来源复核失败。") };
  } finally {
    release();
    if (submitted || created) invalidate();
  }
}

export function registerImports(server: PluginServerContext, signal: AbortSignal) {
  let cache: { client: DaemonClientCore; expires: number; value: Promise<Indexes> } | undefined;
  const invalidate = () => { cache = undefined; };
  server.handle(listImportable, (input, context) => withHostClient(context, async client => {
    const hostId = client.getLastServerInfoMessage()!.serverId;
    if (input.refresh || cache?.client !== client || cache.expires <= Date.now()) {
      const entry = { client, expires: Date.now() + 15_000, value: indexes(client, signal) };
      cache = entry;
      void entry.value.catch(() => { if (cache === entry) invalidate(); });
    }
    return discover(client, hostId, input, signal, cache.value);
  }));
  server.handle(importSession, (row, context) => {
    const deadline = Date.now() + 20_000;
    return withHostClient(context, client => importOne(client, row, signal, invalidate, deadline), row.hostId);
  });
  return invalidate;
}
