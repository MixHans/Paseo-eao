import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLeanHostClient } from "@getpaseo/client/node/lean";
import ts from "typescript";

// Load production handlers against an isolated process environment. No host
// discovery command, provider process, actual socket or real account is used.
const require = createRequire(import.meta.url);
const compiled = new Map();
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "archive-cleaner-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { PASEO_HOME: home };
  const modules = new Map();
  function load(file, from = import.meta.url) {
    if (file === "@getpaseo/plugin/server") return { execCommand: () => assert.fail("unexpected CLI call") };
    if (!file.startsWith(".")) return require(file);
    const url = new URL(file + ".ts", from);
    if (modules.has(url.href)) return modules.get(url.href);
    if (!compiled.has(url.href)) {
      const code = ts.transpileModule(readFileSync(url, "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      }).outputText;
      compiled.set(url.href, Function("exports", "require", "process", code));
    }
    const exports = {};
    modules.set(url.href, exports);
    compiled.get(url.href)(exports, name => load(name, url), { env, platform: process.platform });
    return exports;
  }
  const host = load("../server/host-client");
  const deletion = load("../server/archive-delete");
  const policy = load("../server/cleanup-policy");
  const handles = load("../server/deleted-handles");
  const imports = load("../server/import");
  const workflow = load("../server/workflow");
  const { Lifecycle } = load("../server/lifecycle");
  const life = new Lifecycle();
  t.after(() => life.dispose());
  const { signal } = life;
  const handlers = {};
  const server = {
    handle: (contract, handler) => { handlers[contract.name] = handler; },
    addHook: (name, handler) => { handlers[name] = handler; return () => {}; },
  };
  const context = {
    signal,
    paseo: { hosts: { list: async () => ({ self: { serverId: hostId } }) }, agents: {} },
  };
  const settings = join(home, "archive-cleaner-settings.json");
  return { deletion, policy, handles, host, imports, workflow, home, settings, life, signal, server, handlers, context };
}

const hostId = "srv_mock";
const archivedAt = "2023-10-10T10:00:00.000Z";
const noop = () => {};
const target = { hostId, id: "agent-A", archivedAt };
const row = (id, more = {}) => ({
  id, archivedAt, workspaceId: "workspace", provider: "profile/codex", status: "closed", labels: {},
  persistence: { sessionId: id + "-session", nativeHandle: id + "-native" }, pendingPermissions: [], ...more,
});
const page = entries => ({ entries, pageInfo: { nextCursor: null, hasMore: false } });

function fakeClient(initial = [row(target.id)]) {
  const agents = new Map(initial.map(a => [a.id, a]));
  const listeners = new Set();
  const calls = [];
  const client = {
    agents, calls, listeners,
    getConnectionState: () => ({ status: "connected" }),
    getLastServerInfoMessage: () => ({ serverId: hostId }),
    fetchAgentHistory: async input => {
      calls.push("scan");
      assert.equal(input.filter.includeBackground, true);
      return page([...agents.values()].map(agent => ({ agent })));
    },
    fetchAgent: async ({ agentId }) => {
      calls.push("read");
      return agents.has(agentId) ? { agent: agents.get(agentId) } : null;
    },
    subscribeRawMessages: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reply: (agentId, requestId = "req") => {
      for (const listener of listeners) listener({ type: "agent_deleted", payload: { agentId, requestId } });
    },
    deleteAgent: async id => {
      calls.push("delete:" + id);
      agents.delete(id);
      client.reply(id);
    },
  };
  return client;
}

test("0.22.3 real Lean deleteAgent waits for the matching request and exposes the complete raw reply", async t => {
  const { deletion, signal } = await fixture(t);
  const client = createLeanHostClient("ws://mock.invalid", {
    clientId: "isolated-test", clientType: "cli", transportFactory: () => assert.fail("no networking"),
  });
  t.after(() => client.close());
  client.sendRequest = async ({ requestId, message, select }) => {
    assert.equal(message.type, "delete_agent_request");
    assert.equal(message.agentId, target.id);
    const payload = { requestId, agentId: message.agentId };
    const reply = { type: "agent_deleted", payload };
    assert.equal(select({ ...reply, payload: { ...payload, requestId: "mismatch" } }), null);
    assert.equal(select(reply), payload);
    client.deliverSessionMessage(reply);
    return payload;
  };
  await deletion.deleteWithReceipt(client, target.id, signal);
});

test("confirmed removal checks exact ID twice, verifies after, and records both handles under the full provider", async t => {
  const { deletion, signal, handles } = await fixture(t);
  const client = fakeClient();
  const result = await deletion.deleteOne(client, target, signal, noop);
  assert.equal(result.state, "deleted");
  assert.deepEqual(client.calls, ["read", "read", "delete:agent-A", "read"]);
  assert.equal(client.listeners.size, 0);
  assert.deepEqual([...(await handles.loadDeletedHandles())], ["session", "native"].map(h =>
    handles.makeHandleKey("profile/codex", target.id + "-" + h)));
  assert.deepEqual(await handles.loadPendingDeletes(), []);
});

test("missing, wrong, duplicate or unverifiable acknowledgement stops deletion and journals uncertainty", async t => {
  const { signal, deletion, handles } = await fixture(t);
  for (const kind of ["missing", "wrong", "duplicate", "empty", "timeout", "read-error", "still-present"]) {
    const client = fakeClient([row(kind)]);
    client.deleteAgent = async id => {
      if (kind === "timeout") throw new Error("timeout");
      if (kind !== "still-present") client.agents.delete(id);
      if (kind === "read-error") client.fetchAgent = async () => { throw new Error("offline"); };
      if (kind !== "missing") client.reply(kind === "wrong" ? "wrong-target" : id, kind === "empty" ? "" : "req");
      if (kind === "duplicate") client.reply("another-agent");
    };
    const result = await deletion.deleteOne(client, { ...target, id: kind }, signal, noop);
    assert.equal(result.state, "unknown", kind);
    assert.equal(client.listeners.size, 0);
  }
  assert.equal((await handles.loadPendingDeletes()).length, 7);
});

test("skip stale, prefix-resolved or active targets and reject identity mismatch before mutation", async t => {
  const { signal, deletion, handles } = await fixture(t);
  for (const patch of [{ id: "prefix-match" }, { archivedAt: null }, { status: "running" }, { status: "initializing" },
    { status: "other" }, { waitingOn: 1 }, { localWaitingOn: 1 }, { activeTurn: {} }, { backgroundWork: { count: 1 } },
    { pendingPermissions: [{}] }, { nextTurnPending: true }, { internal: true }]) {
    const client = fakeClient();
    client.fetchAgent = async () => ({ agent: row(target.id, patch) });
    assert.equal((await deletion.deleteOne(client, target, signal, noop)).state, "skipped");
    assert.equal(client.calls.length, 0);
  }
  const client = fakeClient();
  assert.equal((await deletion.deleteOne(client, { ...target, hostId: "wrong" }, signal, noop)).state, "failed");
  let reads = 0;
  client.fetchAgent = async () => ({ agent: row(target.id, { archivedAt: ++reads === 1 ? archivedAt : null }) });
  assert.equal((await deletion.deleteOne(client, target, signal, noop)).state, "skipped");
  assert.deepEqual(await handles.loadPendingDeletes(), []);
});

test("manual and scheduled deletes exclude each other and imports sharing either handle", async t => {
  const { signal, handles, deletion } = await fixture(t);
  const client = fakeClient();
  const lock = Promise.withResolvers(), done = Promise.withResolvers();
  const running = deletion.deleteOne(client, target, signal, noop, async () => { lock.resolve(); return done.promise; });
  await lock.promise;
  assert.equal((await deletion.deleteOne(client, target, signal, noop)).state, "skipped");
  assert.equal(handles.claimHandles([handles.makeHandleKey("profile/codex", "agent-A-native")]), undefined);
  done.resolve(true);
  assert.equal((await running).state, "deleted");
});

test("record writes serialize, cap retention, surface corruption and never treat it as empty", async t => {
  const { handles, home } = await fixture(t);
  const keys = Array.from({ length: 5020 }, (_, i) => handles.makeHandleKey("p", String(i)));
  await handles.recordDeletedHandles(keys.slice(0, 5000));
  await Promise.all(keys.slice(5000).map(k => handles.recordDeletedHandles([k])));
  assert.deepEqual([...(await handles.loadDeletedHandles())], keys.slice(-5000));
  const file = join(home, "archive-cleaner-deleted-handles.json");
  for (const invalid of ["[", "null", '["wrong"]', '[123]']) {
    await writeFile(file, invalid);
    await assert.rejects(handles.loadDeletedHandles(), /损坏/);
    await assert.rejects(handles.recordDeletedHandles(keys), /损坏/);
    assert.equal(await readFile(file, "utf8"), invalid);
  }
});

test("one paginated discovery, max 20 serial deletions and a durable stop after unknown", async t => {
  const { signal, policy, handles } = await fixture(t);
  const client = fakeClient(Array.from({ length: 24 }, (_, i) => row(String(i))));
  const settings = await policy.updatePolicy({ hostId, autoCleanArchivedEnabled: true }, signal);
  await policy.cleanPass(client, settings, signal, noop);
  assert.equal(client.calls.filter(c => c === "scan").length, 1);
  assert.equal(client.calls.filter(c => c.startsWith("delete")).length, 20);
  const sends = [];
  client.deleteAgent = async id => { sends.push(id); };
  await policy.cleanPass(client, settings, signal, noop);
  assert.deepEqual(sends, ["20"]);
  assert.match((await policy.loadPolicy()).lastAutoCleanSummary, /未知 1/);
  await policy.cleanPass(client, settings, signal, noop);
  assert.deepEqual(sends, ["20", "21"]);
  assert.equal((await handles.loadPendingDeletes()).length, 2);
});

test("legacy policy requires host opt-in, bad policy blocks cleanup and version changes veto a pending send", async t => {
  const { signal, policy, settings } = await fixture(t);
  const legacy = { autoOpenSubagentTab: false, autoCleanArchivedEnabled: true, autoCleanArchivedDays: 23 };
  await writeFile(settings, JSON.stringify(legacy));
  const previous = await policy.loadPolicy();
  assert.equal(previous.autoCleanArchivedEnabled, false);
  assert.equal(previous.autoCleanArchivedDays, 23);
  assert.equal(previous.autoOpenSubagentTab, false);
  const snapshot = await policy.updatePolicy({ hostId, autoCleanArchivedEnabled: true }, signal);
  const client = fakeClient();
  const fetch = client.fetchAgent;
  client.fetchAgent = async input => {
    if (client.calls.filter(c => c === "read").length === 1) {
      await policy.updatePolicy({ hostId, autoCleanArchivedEnabled: false, autoCleanArchivedDays: 30 }, signal);
    }
    return fetch(input);
  };
  await policy.cleanPass(client, snapshot, signal, noop);
  const next = await policy.loadPolicy();
  assert.equal(next.autoCleanArchivedEnabled, false);
  assert.equal(next.autoCleanArchivedDays, 30);
  assert.equal(next.policyVersion, snapshot.policyVersion + 1);
  assert.equal(next.lastAutoCleanSummary, snapshot.lastAutoCleanSummary);
  assert.ok(!client.calls.some(c => c.startsWith("delete")));
  await writeFile(settings, "{");
  await assert.rejects(policy.loadPolicy(), /损坏/);
  await assert.rejects(policy.updatePolicy({ hostId, autoCleanArchivedEnabled: true }, signal), /损坏/);
  assert.equal(await readFile(settings, "utf8"), "{");
});

test("counts distinguish zero and errors, cache scans, and reject stale in-flight results", async t => {
  const { host, policy, life, server, handlers, context } = await fixture(t);
  const client = fakeClient([]);
  host.hostPool.run = (_, run) => run(client);
  policy.registerPolicy(server, life, noop);
  const get = (refresh = false) => handlers["get-workflow-settings"]({ refresh }, context);
  assert.equal((await get()).expiredCountStatus, "ok");
  assert.equal((await get()).expiredArchivedCount, 0);
  assert.deepEqual(client.calls, ["scan"]);
  client.fetchAgentHistory = async () => { throw new Error("disconnected"); };
  assert.equal((await get(true)).expiredCountStatus, "error");
  client.fetchAgentHistory = async () => {
    await handlers["update-workflow-settings"]({ hostId, autoCleanArchivedDays: 7 }, context);
    return page([{ agent: row("old") }]);
  };
  const result = await get(true);
  assert.equal(result.autoCleanArchivedDays, 7);
  assert.equal(result.expiredCountStatus, "error");
});

test("disposal between preflight and send cannot dispatch a deletion", async t => {
  const { deletion, life, signal } = await fixture(t);
  const client = fakeClient();
  await deletion.deleteOne(client, target, signal, noop, async () => { await life.dispose(); return true; });
  assert.ok(!client.calls.some(c => c.startsWith("delete")));
});


function providerClient(cwd) {
  const client = fakeClient([]);
  const record = {
    cwd, providerId: "profile/codex", providerLabel: "Codex", providerHandleId: "h", title: "source",
    firstPromptPreview: null, lastActivityAt: archivedAt,
  };
  return Object.assign(client, {
    source: record,
    getProvidersSnapshot: async () => ({ entries: [{ provider: record.providerId, enabled: true, status: "ready" }] }),
    listProjects: async () => ({ projects: [] }),
    fetchWorkspaces: async () => page([]),
    fetchRecentProviderSessions: async () => ({ entries: [record] }),
    importAgent: async args => {
      client.calls.push("import");
      return row("new", { archivedAt: null, workspaceId: args.workspaceId, persistence: { sessionId: "h" } });
    },
  });
}

async function candidate(imports, client, signal) {
  const result = await imports.discover(client, hostId, { limit: 15, query: "search" }, signal);
  return { ...result.groups[0].sessions[0], hostId };
}

test("import rechecks signed ownership, current provider readiness, source cwd, null workspace and real directory", async t => {
  const { imports, home, signal } = await fixture(t);
  const client = providerClient(home);
  const request = await candidate(imports, client, signal);
  const valid = await imports.importOne(client, request, signal, noop);
  assert.equal(valid.agentId, "new");
  const directory = join(home, "file");
  await writeFile(directory, "not a folder");
  await assert.rejects(imports.verifiedDirectory(directory), /目录/);
  await assert.rejects(imports.verifiedDirectory("relative"), /绝对路径/);
  await assert.rejects(imports.verifiedDirectory(join(home, "missing")));
  for (const overrides of [
    { getProvidersSnapshot: async () => ({ entries: [] }) },
    { fetchRecentProviderSessions: async () => ({ entries: [] }) },
    { fetchRecentProviderSessions: async () => ({ entries: [{ ...client.source, cwd: directory }] }) },
    { listProjects: async () => ({ projects: [{ projectId: "p", projectRootPath: home }] }) },
    {
      listProjects: async () => ({ projects: [{ projectId: "p", projectRootPath: home }] }),
      fetchWorkspaces: async () => page([{ id: "new", projectId: "p", workspaceDirectory: home }]),
    },
  ]) {
    const stale = Object.assign(providerClient(home), overrides);
    const result = await imports.importOne(stale, request, signal, noop);
    assert.equal(result.agentId, null);
    assert.ok(result.error);
    assert.equal(stale.calls.includes("import"), false);
  }
  const forged = await imports.importOne(client, { ...request, discoveryToken: "tampered" }, signal, noop);
  assert.match(forged.error, /归属/);
});

test("import blocks archived, unavailable, tombstoned and concurrently submitted sessions, and reports unknown", async t => {
  const { imports, home, signal, handles } = await fixture(t);
  const client = providerClient(home);
  const request = await candidate(imports, client, signal);
  client.agents.set("hidden", row("hidden", { persistence: { nativeHandle: "h" }, providerUnavailable: true }));
  assert.match((await imports.importOne(client, request, signal, noop)).error, /归档/);
  client.agents.clear();
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  client.importAgent = async () => { started.resolve(); await gate.promise; throw new Error("lost connection"); };
  const pending = imports.importOne(client, request, signal, noop);
  await started.promise;
  assert.match((await imports.importOne(client, request, signal, noop)).error, /正在操作/);
  gate.resolve();
  assert.equal((await pending).unknown, true);
  await handles.recordDeletedHandles([handles.makeHandleKey("profile/codex", "h")]);
  assert.match((await imports.importOne(client, request, signal, noop)).error, /删除记录/);
});

test("nested import validates newly created workspace and checks source again before writing", async t => {
  const { imports, home, signal } = await fixture(t);
  const child = await mkdtemp(join(home, "subdirectory-"));
  const client = providerClient(child);
  client.listProjects = async () => ({ projects: [{ projectId: "p", projectRootPath: home }] });
  const request = await candidate(imports, client, signal);
  client.createWorkspace = async ({ source }) => {
    assert.equal(source.projectId, "p");
    client.fetchWorkspaces = async () => page([{ projectId: "p", id: "nested", workspaceDirectory: child }]);
    return { workspace: { id: "nested" } };
  };
  assert.equal((await imports.importOne(client, request, signal, noop)).agentId, "new");
  assert.match((await imports.importOne(client, request, signal, noop)).error, /归属/);
});

test("parallel checkouts coalesce discovery and connection, disconnected and mismatched hosts are evicted", async t => {
  const { host } = await fixture(t);
  let probes = 0, opens = 0, closes = 0, connectedHost = hostId;
  const pool = new host.HostPool(async () => { probes++; return "mock"; }, (_, config) => {
    assert.equal(config.capabilities.projectless_workspaces, true);
    const c = fakeClient();
    return Object.assign(c, {
      async connect() { opens++; },
      getLastServerInfoMessage: () => ({ serverId: connectedHost }),
      subscribeConnectionStatus: fn => { c.disconnect = () => fn({ status: "disconnected" }); return noop; },
      close: async () => { closes++; },
    });
  });
  const run = () => pool.run(hostId, async client => client);
  const [first, second] = await Promise.all([run(), run()]);
  assert.equal(first, second);
  assert.equal(await run(), first);
  assert.deepEqual([probes, opens, closes], [1, 1, 0]);
  first.disconnect();
  assert.notEqual(await run(), first);
  assert.deepEqual([probes, opens, closes], [2, 2, 1]);
  connectedHost = "someone-else";
  await assert.rejects(run(), /身份/);
  assert.equal(closes, 2);
  await pool.dispose();
  await assert.rejects(run(), /停用/);
});

test("cross-host same parent ID and nested activity enter the relation stamp, with distinct running authorization", async t => {
  const { host, workflow, server, handlers, life, context } = await fixture(t);
  const active = (id, parent) => row(id, { archivedAt: null, labels: parent ? {
    "paseo.parent-agent-id": parent, "paseo.parent-server-id": "elsewhere",
  } : {} });
  const parent = active("parent");
  const child = active("child", "parent");
  const grandchild = active("nested", "child");
  const client = fakeClient([parent, child, grandchild]);
  host.hostPool.run = (_, run) => run(client);
  workflow.registerWorkflowTools(server, life, noop);
  let writes = 0;
  context.paseo.agents.ref = () => ({ archive: async () => { writes++; return { archivedAt }; } });
  const target = { hostId, agentId: "parent", workspaceId: "workspace" };
  const before = await handlers["inspect-agent-relation"](target, context);
  assert.equal(before.childCount, 2);
  assert.equal(before.isRunning, false);
  assert.equal(workflow.describeRelation(hostId, parent, [grandchild, child]).relationStamp, before.relationStamp);
  grandchild.status = "running";
  const submit = (relationStamp, allowRunning) =>
    handlers["archive-agent-safely"]({ ...target, relationStamp, allowRunning }, context);
  const changed = await submit(before.relationStamp, true);
  assert.equal(changed.needsReconfirm, true);
  assert.equal(changed.relation.isRunning, true);
  assert.equal((await submit(changed.relation.relationStamp, false)).needsReconfirm, true);
  assert.equal(writes, 0);
  assert.equal((await submit(changed.relation.relationStamp, true)).ok, true);
  assert.equal(writes, 1);
});

test("batch checks each workspace and activity, detects newly linked children and stops at invalid archive receipt", async t => {
  const { host, workflow, server, handlers, life, context } = await fixture(t);
  const agent = (id, patch = {}) => row(id, { archivedAt: null, ...patch });
  const rows = [agent("ok"), agent("changed"), agent("bg", { background: true }), agent("internal", { internal: true }),
    agent("working", { nextTurnPending: true }), agent("moved", { workspaceId: "other" }), agent("unknown"), agent("last")];
  const client = fakeClient(rows);
  host.hostPool.run = (_, run) => run(client);
  workflow.registerWorkflowTools(server, life, noop);
  const writes = [];
  context.paseo.agents.ref = id => ({ archive: async () => {
    writes.push(id);
    client.agents.set("new", agent("new", { labels: { "paseo.parent-agent-id": "changed" } }));
    return { archivedAt: id === "unknown" ? "invalid" : archivedAt };
  } });
  const result = await handlers["batch-archive-agents"]({
    hostId, targets: rows.map(a => ({ id: a.id, workspaceId: "workspace" })),
  }, context);
  assert.deepEqual(writes, ["ok", "unknown"]);
  assert.deepEqual(result.archivedIds, ["ok"]);
  assert.deepEqual(result.skipped.map(s => s.id), ["changed", "bg", "internal", "working", "moved"]);
  assert.equal(result.unknown[0].id, "unknown");
});

test("subagent publication checks parent host, load-time preference and unload", async t => {
  const { workflow, policy, server, handlers, life, context, signal } = await fixture(t);
  workflow.registerWorkflowTools(server, life, noop);
  const events = [];
  handlers["subagent-created"]({}, { signal, push: async e => events.push(e) });
  const agent = row("child", { parentAgentId: "parent", archivedAt: null,
    labels: { "paseo.parent-agent-id": "parent", "paseo.parent-server-id": "other" } });
  context.paseo.agents.ref = () => ({ refresh: async () => ({ agent }) });
  const invoke = () => handlers["agent.create.after"]({ agent }, context);
  await invoke();
  assert.equal(events.length, 0);
  agent.labels["paseo.parent-server-id"] = hostId;
  await invoke();
  assert.equal(events.length, 1);
  assert.equal(events[0].parentServerId, hostId);
  await policy.updatePolicy({ hostId, autoOpenSubagentTab: false }, signal);
  await invoke();
  await life.dispose();
  await invoke();
  assert.equal(events.length, 1);
});


test("a projectless workspace is bound just like a project workspace, and no active workspace requests a fresh one", async t => {
  const { imports, signal, home } = await fixture(t);
  const client = providerClient(home);
  const initial = await candidate(imports, client, signal);
  let submitted;
  client.importAgent = async args => {
    submitted = args;
    return row("new-agent", { archivedAt: null, workspaceId: args.workspaceId ?? "new" });
  };
  assert.equal((await imports.importOne(client, initial, signal, noop)).agentId, "new-agent");
  assert.equal(submitted.newWorkspace, true);
  client.fetchWorkspaces = async () => page([{ projectId: null, id: "standalone", workspaceDirectory: home }]);
  const changed = await imports.importOne(client, initial, signal, noop);
  assert.match(changed.error, /归属/);
  const fresh = await candidate(imports, client, signal);
  assert.equal(fresh.workspaceId, "standalone");
  assert.equal((await imports.importOne(client, fresh, signal, noop)).agentId, "new-agent");
  assert.equal(submitted.workspaceId, "standalone");
  assert.equal(submitted.newWorkspace, undefined);
});

test("expired preflight budgets cannot trigger a late write", async t => {
  const { imports, deletion, signal, home } = await fixture(t);
  const client = providerClient(home);
  const selected = await candidate(imports, client, signal);
  assert.match((await imports.importOne(client, selected, signal, noop, 1)).error, /超时/);
  assert.equal(client.calls.includes("import"), false);
  const archived = fakeClient();
  assert.equal((await deletion.deleteOne(archived, target, signal, noop, undefined, 1)).state, "skipped");
  assert.ok(!archived.calls.some(c => c.startsWith("delete")));
});
