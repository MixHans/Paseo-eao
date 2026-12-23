import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Real React and Query from the offline Metro bundle. All RPCs and layouts are local fixtures.
function mount(sources) {
  const React = r(46), h = React.createElement, query = r(668);
  const host = React.createContext("");
  const cache = new query.QueryClient();
  const root = r(96).createRoot(document.querySelector("#root"));
  const calls = window.events = [];
  let count = 0;
  const item = { label: "Codex", target: "codex", loggedIn: true, hasUpdate: true, supportsRemoteCheck: true };
  const job = { target: "codex", jobId: "job-A", status: "running" };
  const session = { target: "codex", sessionId: "", url: "https://example.invalid/login", status: "pending" };
  const relation = { agentId: "agent", title: "Agent", childCount: 0, hasParent: true, isRunning: false, relationStamp: "first" };
  let risk = false;
  const resolve = id => ({ workspaceId: id, get: () => ({
    tabs: [{ id: "tab", panelId: "paseo/agent", params: { agentId: window.reopened && id === "other" ? "two" : "agent" } }],
  }), close: tab => calls.push(["closed", tab]),
    open: (target, options) => { calls.push(["reveal", target, options]); return { tabId: "new" }; },
  });
  const { useSubscription, PluginRpcProvider } = r(771);
  const subscribe = (method, input, observer) => {
    calls.push(["subscribe", method, input]);
    window.hidden = { input, push: observer.event };
    const release = () => calls.push(["released", input]);
    return Object.assign(release, { ready: Promise.resolve(), release });
  };
  const client = {
    useSubscription,
    useWorkspaceLayout: resolve,
    useRpc: contract => {
      const id = React.useContext(host);
      return async input => {
        calls.push([id, contract.name, input]);
        switch (contract.name) {
          case "get-cli-auth-status":
            return input.prepareCodexReset ? { hostId: id, codexHome: "/example/.codex", codexResetToken: "verified" } : { items: [item] };
          case "start-cli-login": session.sessionId = "login-" + ++count; return { ...session };
          case "poll-cli-login": return { ...session };
          case "check-cli-versions": return { items: [item] };
          case "start-cli-update": case "poll-cli-update": return { ...job };
          case "logout-cli": return { ok: true, output: "ok" };
          case "inspect-agent-relation": return { ...relation };
          case "archive-agent-safely":
            if (risk) return { ok: true };
            risk = true;
            return { ok: false, needsReconfirm: true, relation: { ...relation, relationStamp: "second", isRunning: true } };
          case "list-archived": return { sessions: [
            { id: "x", title: "invalid", archivedAt: "2025-02-30T00:00:00Z" },
            ...["a","b","c"].map(id => ({ id, title: "Archived " + id, archivedAt: "2024-10-10T00:00:00Z" })),
          ] };
          case "delete-archived":
            return { deletedIds: [], skipped: [], failed: [], unknown: [{ id: input.sessions[0].id, message: "无回执" }] };
          case "list-unarchived-candidates": return { candidates: [
            { id: "one", title: "First", status: "closed", workspaceId: "other" },
            { id: "two", title: "Second", status: "closed", workspaceId: "other" },
            { id: "three", title: "Third", status: "closed", workspaceId: null },
          ] };
          case "batch-archive-agents": return { archivedIds: [input.targets[0].id], skipped: [], failed: [], unknown: [] };
          case "list-importable": return { hasMore: false, errors: [], groups: [{
            id: "group", title: "Project", directory: "/example", sessions: ["a", "b"].map(handle => ({
              title: "Import " + handle, providerLabel: "Codex", providerId: "codex", handle, cwd: "/example",
              discoveryToken: "token", updatedAt: "", workspaceId: null,
            })),
          }] };
          case "import-session": return new Promise(resolve => { window.imported = () => resolve({ agentId: "new" }); });
          default: throw new Error("unexpected " + contract.name);
        }
      };
    },
  };
  const Row = ({ label, actionLabel, onPress, disabled, hint, error }) =>
    h("div", null, label, hint, error, onPress && h("button", { onClick: onPress, disabled }, actionLabel || label));
  const Wrap = ({ children }) => h("div", null, children);
  const Modal = Object.assign(({ children }) => h("div", null, children), { Content: Wrap });
  const ui = {
    Modal, Icon: () => null, SettingsAction: Row, ComposerPill: Row, SettingsCard: Wrap,
    SettingsSection: Wrap, SettingsRow: Row, ScrollView: Wrap, Loading: () => null,
    SettingsInput: ({ initialValue, onChangeText }) => h("input", { defaultValue: initialValue, onChange: e => onChangeText(e.target.value) }),
    copyText: async () => {}, useToast: () => ({ show() {} }),
  };
  const deps = {
    react: React, "react/jsx-runtime": r(321), "react-native": r(1660), zod: r(429),
    "@getpaseo/plugin": r(2122), "@getpaseo/plugin/client": client, "@getpaseo/plugin/client/ui": ui,
    "@tanstack/react-query": query,
  };
  function load(name) {
    if (deps[name]) return deps[name];
    const key = name.split("/").at(-1);
    if (!sources[key]) throw Error(name);
    const result = deps[name] = {};
    Function("exports", "require", sources[key])(result, load);
    return result;
  }
  const Screen = load("./extensions-screen").ExtensionsScreen;
  const Pill = load("./agent-archive-pill").AgentArchivePill;
  const Hidden = load("./hidden-subagents-pill").HiddenSubagentsPill;
  const theme = r(3180).toPluginTheme(r(350).lightTheme);
  window.show = (id, tab) => {
    const props = { host: { id, label: id }, layout: { compact: false }, params: { tab }, theme,
      resolveLayout: resolve, workspaceId: "ws", agentId: "agent" };
    root.render(h(query.QueryClientProvider, { client: cache },
      h(host.Provider, { value: id }, tab === "hidden"
        ? h(PluginRpcProvider, { subscribe }, h(Hidden, props)) : h(tab === "pill" ? Pill : Screen, props))));
  };
  window.show("A", "cli-login");
}

export async function verifyExtensions(page) {
  const files = ["shared/cli", "shared/archive", "shared/import", "shared/workflow", "client/cli-task",
    "client/query-keys", "client/web", "client/workspace-tabs-helper", "client/use-live", "client/batch",
    "shared/hidden-subagents",
    ...["extensions-screen", "agent-archive-pill", "hidden-subagents-pill", "archive-screen", "import-screen", "cli-login-view",
      "cli-update-view", "selection-row"].map(file => "client/" + file + ".tsx")];
  const sources = {};
  for (const path of files) {
    const fileName = path.endsWith("tsx") ? path : path + ".ts";
    sources[path.split("/").at(-1).split(".")[0]] = ts.transpileModule(
      readFileSync(new URL("../" + fileName, import.meta.url), "utf8"), {
        fileName, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
  }
  await page.evaluate(mount, sources);
  const button = name => page.getByRole("button", { name, exact: true });
  const show = (id, tab) => page.evaluate(([a,b]) => window.show(a,b), [id, tab]);
  const auth = page.locator("input").first();
  await button("重新获取链接").click();
  await button("手动输入裸码").waitFor();
  await auth.fill("first-session");
  await button("重新获取链接").click();
  await page.waitForFunction(() => window.events.some(([,name,input]) => name === "poll-cli-login" && input.sessionId === "login-2"));
  assert.equal(await auth.inputValue(), "");
  await show("A", "cli-update");
  await button("立即更新").click();
  await button("取消更新").waitFor();
  await show("B", "cli-update");
  await button("立即更新").waitFor();
  await show("B", "cli-login");
  await button("重新获取链接").waitFor();
  assert.equal(await button("取消登录").count(), 0);
  await show("A", "cli-update");
  await button("取消更新").waitFor();
  await show("A", "cli-login");
  await button("取消登录").waitFor();
  assert.equal(await page.evaluate(() => window.events.some(([id,name]) => id === "B" && name.startsWith("poll-cli"))), false);
  await button("退出并彻底重置").click();
  await page.getByText(/example\/.codex/).waitFor();
  await button("确认重置").click();
  await page.waitForFunction(() => window.events.some(([,name]) => name === "logout-cli"));
  assert.deepEqual(await page.evaluate(() => window.events.find(([,name]) => name === "logout-cli")[2]),
    { hostId: "A", codexHome: "/example/.codex", codexResetToken: "verified", target: "codex" });
  await show("A", "archive");
  await page.getByText(/时间未知/).waitFor();
  await page.getByRole("checkbox", { name: "全选归档" }).click();
  await button("删除所选…").click();
  await button("确认删除").click();
  await page.getByText(/尚未提交 2 条/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.events.filter(([,name]) => name === "delete-archived")
    .map(([, , input]) => input.sessions[0].id)), ["a"]);
  await button("扫描未归档").click();
  await page.getByText(/布局未知 1 条/).waitFor();
  await button("勾选安全项").click();
  await page.evaluate(() => { window.reopened = true; });
  await button("归档所选").click();
  await page.getByText(/标签已重新打开/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.events.filter(([,name]) => name === "batch-archive-agents")
    .map(([, , input]) => input.targets)), [[{ id: "one", workspaceId: "other" }]]);
  await show("A", "import");
  await page.getByRole("checkbox", { name: "全选本组 2 条" }).click();
  await button("导入所选").click();
  await page.waitForFunction(() => !!window.imported);
  await show("B", "cli-login");
  await button("重新获取链接").waitFor();
  await show("A", "import");
  await page.getByText(/正在等待已提交项的回执/).waitFor();
  assert.equal(await page.getByRole("checkbox", { name: "全选本组 2 条" }).getAttribute("aria-disabled"), "true");
  await page.evaluate(() => window.imported());
  await page.getByText(/尚未提交 1 条/).waitFor();
  assert.equal(await page.evaluate(() => window.events.filter(([,name]) => name === "import-session").length), 1);
  await show("A", "pill");
  await button("关闭并归档").click();
  await button("确认归档").click();
  await button("确认中断并归档").click();
  await page.waitForFunction(() => window.events.some(([key]) => key === "closed"));
  assert.deepEqual(await page.evaluate(() => window.events.filter(([,name]) => name === "archive-agent-safely")
    .map(([, , input]) => [input.relationStamp, input.allowRunning])), [["first", false], ["second", true]]);
  await show("A", "hidden");
  await page.waitForFunction(() => window.hidden?.input.hostId === "A");
  assert.equal(await page.locator("#root").innerText(), "");
  await page.evaluate(() => window.hidden.push({ items: [{
    id: "child", title: "测试子任务", status: "running", workspaceId: "ws", provider: "codex",
    model: "model", pendingPermissionsCount: 1, createdAt: "2026-01-01T00:00:00Z",
  }] }));
  const pill = button("隐藏子任务 1 · 1 运行中 · 1 待审批");
  await pill.click();
  await button("打开对话").click();
  await button("打开对话").waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.events.filter(([key]) => key === "reveal")), [
    ["reveal", { panelId: "paseo/agent", params: { agentId: "child" } }, { intent: "reveal" }],
  ]);
  await pill.click();
  await button("打开对话").waitFor();
  await show("B", "hidden");
  await page.waitForFunction(() => window.hidden.input.hostId === "B");
  assert.equal(await page.locator("#root").innerText(), "");
  assert.deepEqual(await page.evaluate(() => window.events.filter(([key]) => key === "released")),
    [["released", { hostId: "A", agentId: "agent" }]]);
}
