import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as archive from "../shared/archive.ts";
import * as cli from "../shared/cli.ts";
import * as sidebar from "../shared/sidebar.ts";
import * as workflow from "../shared/workflow.ts";
import * as imports from "../shared/import.ts";
import * as hidden from "../shared/hidden-subagents.ts";
import { closeOriginalTab, originalTab, tabSnapshot } from "../client/workspace-tabs-helper.ts";
import { submitSerial, takeBatchNotice } from "../client/batch.ts";
import { invalidateUsage, usageGeneration } from "../client/query-keys.ts";

const hostId = "host-A", workspaceId = "workspace", agentId = "agent";
const agent = { hostId, workspaceId, agentId };
const session = { id: agentId, archivedAt: "2026-01-01T00:00:00Z" };
const item = { id: agentId, message: "待核实" };
const target = { target: "codex" };
const ok = { ok: true };
const job = { ...target, jobId: "job", beforeVersion: null, afterVersion: null, output: "", status: "running" };
const login = { ...target, sessionId: "id", mode: "browser", status: "pending", url: null, userCode: null, output: "" };
const relation = { agentId, title: "a", status: "idle", hasParent: false, parentAgentId: null,
  parentServerId: null, childCount: 0, childTitles: [], isRunning: false, relationStamp: "stamp" };
const settings = { autoOpenSubagentTab: true, autoCleanArchivedEnabled: false, autoCleanArchivedDays: 15,
  expiredArchivedCount: 0, expiredCountStatus: "error", lastAutoCleanAt: null, lastAutoCleanSummary: null };
const reset = { hostId, codexHome: "/example/.codex", codexResetToken: "once" };
const calls = {
  "list-archived": [{}, { sessions: [{ ...session, title: "session" }] }],
  "delete-archived": [{ hostId, sessions: [session] }, { deletedIds: [], failed: [], skipped: [], unknown: [item], warnings: [] }],
  "list-importable": [{ refresh: true, limit: 15 }, { groups: [], hasMore: false, errors: [] }],
  "import-session": [{ hostId, providerId: "a/b", handle: "h", cwd: "/example", workspaceId: null,
    discoveryToken: "ticket" }, { agentId: null, unknown: true }],
  "get-workflow-settings": [{}, settings],
  "update-workflow-settings": [{ hostId, autoCleanArchivedDays: 15 }, settings],
  "inspect-agent-relation": [agent, relation],
  "archive-agent-safely": [{ ...agent, allowRunning: false, relationStamp: "stamp" }, { ok: false, needsReconfirm: true, relation }],
  "list-unarchived-candidates": [{}, { candidates: [], workspaceIds: [] }],
  "batch-archive-agents": [{ hostId, targets: [{ id: agentId, workspaceId }] }, { archivedIds: [], skipped: [], failed: [], unknown: [item] }],
  "open-workspace-folder": [{ hostId, validateWorkspaceId: workspaceId, expectedDirectory: "/example" }, { ...ok, verifiedDirectory: "/example" }],
  "set-workspace-read-state": [{ hostId, workspaceId, unread: false, expectedLastUserMessageAt: null },
    { ...ok, changed: { expectedStatus: "done", expectedStatusEnteredAt: null, expectedLastUserMessageAt: null } }],
  "check-cli-versions": [{}, { checkedAt: "now", items: [] }],
  "start-cli-update": [target, job],
  "poll-cli-update": [{ jobId: "job" }, job],
  "cancel-cli-update": [{ jobId: "job" }, ok],
  "get-cli-auth-status": [{ hostId, prepareCodexReset: true }, { ...reset, items: [], defaultWorkspaceId: null }],
  "start-cli-login": [target, login],
  "poll-cli-login": [{ sessionId: "id" }, login],
  "submit-cli-login-code": [{ sessionId: "id", code: "123", mode: "raw" }, ok],
  "cancel-cli-login": [{ sessionId: "id" }, ok],
  "logout-cli": [{ ...target, ...reset }, { ...ok, output: "" }],
  "open-clean-browser": [{}, { ok: false, error: "missing" }],
  "get-cli-usage": [{ refresh: true, ...target }, { fetchedAt: null, rows: [
    { ...target, status: "available", primaryPct: null, label: "Codex", summaryText: "无可用数据" },
  ] }],
};
const inventory = Object.values({ ...archive, ...cli, ...sidebar, ...workflow, ...imports, ...hidden });
const schemas = inventory.filter(c => c?.input && c?.output);
test("manifest, RPC inventory, subscriptions and v1 identities", () => {
  const manifest = JSON.parse(readFileSync(new URL("../paseo-plugin.json", import.meta.url)));
  assert.equal(manifest.id, "archive-cleaner");
  assert.equal(manifest.requirements.paseo, ">=0.22.3");
  assert.equal(schemas.length, 24);
  assert.deepEqual(schemas.map(c => c.name).sort(), Object.keys(calls).sort());
  const event = { ...agent, parentAgentId: "p", parentServerId: hostId, title: null };
  assert.deepEqual(inventory.filter(c => c?.input && c?.event).map(c => c.name).sort(),
    ["hidden-subagents-changed", "subagent-created"]);
  assert.deepEqual(workflow.subagentCreated.event.parse(event), event);
  assert.deepEqual([sidebar.sidebarDeviceSettings.id, sidebar.sidebarHostSettings.id],
    ["mobile-project-pinned-sidebar", "project-pinned-sidebar-order"]);
});
for (const rpc of schemas) test("wire round-trip " + rpc.name, () => {
  const [input, output] = calls[rpc.name];
  for (const [schema, data] of [[rpc.input, input], [rpc.output, output]]) {
    const encoded = JSON.stringify(schema.parse(data));
    assert.deepEqual(schema.parse(JSON.parse(encoded)), data);
    assert.equal(schema.safeParse(null).success, false);
  }
});
test("reject invalid timestamps, missing ownership, unbounded input and oversized batches", () => {
  for (const input of [{ sessions: [session] }, { hostId, sessions: [session, session] },
    { hostId, sessions: [{ ...session, archivedAt: "invalid" }] }]) {
    assert.equal(archive.deleteArchived.input.safeParse(input).success, false);
  }
  for (const value of ["2026-02-30T01:00:00Z", "1970-01-01T00:00:00Z", "2026-12-21", "not a date"]) {
    assert.equal(archive.archiveInstant.safeParse(value).success, false);
  }
  assert.equal(cli.submitCliLoginCode.input.safeParse({ sessionId: "s", code: "a".repeat(4097) }).success, false);
  assert.equal(workflow.batchArchiveAgents.input.safeParse({ hostId, targets: Array(21).fill({ id: agentId, workspaceId }) }).success, false);
  assert.equal(workflow.updateWorkflowSettings.input.safeParse({ hostId, autoCleanArchivedDays: 0 }).success, false);
});
test("layout reads isolated by installation and commit, malformed and missing layouts stay unknown", () => {
  const tabs = [];
  const resolve = () => ({ workspaceId, get: () => ({ tabs }) });
  const scan = tabSnapshot(resolve);
  const row = { workspaceId, id: agentId };
  assert.equal(scan(row), "closed");
  tabs.push({ id: "tab", panelId: "paseo/agent", params: { agentId } });
  assert.equal(tabSnapshot(resolve)(row), "open");
  assert.equal(scan(row), "closed");
  assert.equal(tabSnapshot(() => { throw Error("offline"); })(row), "unknown");
  assert.equal(scan({ ...row, workspaceId: null }), "unknown");
  tabs[0].params = {};
  assert.equal(tabSnapshot(resolve)(row), "unknown");
});
test("close matches the original tab id, panel and agent together", () => {
  const tab = { id: "tab", panelId: "paseo/agent", params: { agentId } };
  const closed = [];
  const layout = { get: () => ({ tabs: [tab] }), close: id => closed.push(id) };
  assert.equal(originalTab(layout, agentId), "tab");
  const close = () => closeOriginalTab(layout, "tab", agentId);
  tab.panelId = "file";
  assert.equal(close(), false);
  tab.panelId = "paseo/agent";
  tab.params.agentId = "other";
  assert.equal(close(), false);
  tab.params.agentId = agentId;
  tab.id = "replacement";
  assert.equal(close(), false);
  tab.id = "tab";
  assert.equal(close(), true);
  assert.deepEqual(closed, ["tab"]);
});
const rows = ["a", "b", "c"].map(title => ({ title }));
for (const reason of ["unknown", "transport", "unmount"]) test("serial batch stops on " + reason, async () => {
  let live = true, count = 0;
  const result = await submitSerial("a/import", rows, () => live, r => r.title, async () => {
    count++;
    if (reason === "unmount") live = false;
    if (reason === "transport") throw new Error("timeout");
    return { done: !live, unknown: live };
  });
  assert.equal(count, 1);
  assert.equal(result.uncertain, live ? "a" : undefined);
  assert.match(result.details.join(""), /尚未提交 2 条/);
  if (!live) assert.match(takeBatchNotice("a/import"), /尚未提交 2 条/);
  assert.equal(takeBatchNotice("b/import"), "");
});
test("a quick return to a host cannot submit the same batch while its last RPC is unresolved", async () => {
  const key = "quick/import";
  let finish;
  let live = true;
  const first = submitSerial(key, rows, () => live, r => r.title, () =>
    new Promise(resolve => { finish = resolve; }));
  live = false;
  assert.match(takeBatchNotice(key), /正在等待/);
  const blocked = await submitSerial(key, rows, () => true, r => r.title, async () => ({ done: true }));
  assert.deepEqual(blocked.succeeded, []);
  assert.match(blocked.details.join(""), /尚未提交 3 条/);
  finish({ done: false, unknown: true });
  await first;
  assert.match(takeBatchNotice(key), /尚未提交 2 条.*未知/);
  assert.equal(takeBatchNotice("other/import"), "");
  const next = await submitSerial(key, rows, () => true, r => r.title, async () => ({ done: true }));
  assert.deepEqual(next.succeeded, ["a", "b", "c"]);
  assert.equal(takeBatchNotice(key), "");
});
test("account invalidation advances the affected host before its cache is read again", () => {
  const before = usageGeneration("a");
  invalidateUsage({ resetQueries({ queryKey }) {
    assert.equal(usageGeneration("a"), before + 1);
    assert.deepEqual(queryKey, ["paseo-archive-cleaner", "a", "sidebar-cli-usage"]);
  } }, "a");
  assert.equal(usageGeneration("b"), 0);
});
