import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import ts from "typescript";
import * as contracts from "../shared/hidden-subagents.ts";
import { Lifecycle } from "../server/lifecycle.ts";

const require = createRequire(import.meta.url);
const contract = contracts.hiddenSubagentsChanged;
const target = { hostId: "local", agentId: "parent" };
const labels = { "paseo.parent-agent-id": target.agentId };
function child(id, patch = {}) {
  return {
    id, workspaceId: "ws", title: null, status: "idle", provider: "codex", model: null,
    createdAt: "2026-01-02T00:00:00Z", pendingPermissions: [], background: true, labels, ...patch,
  };
}
const page = (agents, nextCursor = null) => ({
  entries: agents.map(agent => ({ agent })), pageInfo: { hasMore: !!nextCursor, nextCursor },
});

// Compile the real modules with only the subscription, React and plugin UI boundaries replaced.
function compile(file) {
  const js = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    fileName: file, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const run = Function("exports", "require", js);
  return (deps = {}) => {
    const exports = {};
    run(exports, name => {
      if (name === "../shared/hidden-subagents") return contracts;
      if (name === "react/jsx-runtime") return require(name);
      if (Object.hasOwn(deps, name)) return deps[name];
      assert.fail("unexpected dependency " + name);
    });
    return exports;
  };
}
const { registerHiddenSubagents } = compile("../server/hidden-subagents.ts")();
const loadPill = compile("../client/hidden-subagents-pill.tsx");

function fixture(t, rows = []) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const life = new Lifecycle();
  t.after(() => life.dispose());
  const hooks = new Map();
  const reads = [], events = [];
  const controller = new AbortController();
  const ctx = {
    signal: controller.signal,
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "local" } }) },
      agents: { list: async input => {
        reads.push(input);
        return typeof rows === "function" ? rows(input) : page(rows);
      } },
    },
    push: async event => events.push(event),
  };
  let subscribe;
  registerHiddenSubagents({
    handle(subscription, handler) {
      assert.equal(subscription, contract);
      subscribe = (input = target, context = ctx) => handler(input, context);
    },
    addHook(name, handler) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  }, life);
  const fire = (name = "agent.turn.after", patch) =>
    hooks.get(name)({ agent: { id: "child", background: true, parentAgentId: target.agentId, ...patch } });
  const tick = async ms => { t.mock.timers.tick(ms); await flush(); };
  return { subscribe, fire, hooks, ctx, controller, events, reads, tick, life };
}

test("hidden subscription requires host and parent, keeps only eight summary fields", async t => {
  assert.equal(contract.name, "hidden-subagents-changed");
  assert.deepEqual(contract.input.parse(target), target);
  for (const bad of [{}, { ...target, hostId: "" }, { ...target, agentId: "" }]) {
    assert.equal(contract.input.safeParse(bad).success, false);
  }
  const f = fixture(t, [
    child("normal", { background: false }), child("unset", { background: undefined }),
    child("truthy", { background: 1 }), child("archived", { archivedAt: "2026-01-01" }),
    child("internal", { internal: true }), child("none", { labels: {} }),
    child("nested", { labels: { "paseo.parent-agent-id": "child" } }),
    ...["", "other", " local "].map(host => child("wrong" + host, {
      labels: { ...labels, "paseo.parent-server-id": host },
    })),
    child("child", {
      labels: { ...labels, "paseo.parent-server-id": "local" },
      runtimeInfo: { model: "active" }, model: "default",
      pendingPermissions: [{ input: "private" }], metadata: { session: "private" },
    }),
  ]);
  await f.subscribe();
  const expected = { items: [{
    id: "child", workspaceId: "ws", title: null, provider: "codex", model: "active",
    status: "idle", createdAt: "2026-01-02T00:00:00Z", pendingPermissionsCount: 1,
  }] };
  assert.deepEqual(f.events, [expected]);
  assert.deepEqual(contract.event.parse(JSON.parse(JSON.stringify(expected))), expected);
  assert.equal(contract.event.safeParse({ items: [{ ...expected.items[0], pendingPermissionsCount: -1 }] }).success, false);
  assert.deepEqual(f.reads[0].filter, { includeBackground: true, includeArchived: false });
  assert.equal(f.reads[0].subscribe, undefined);
});

test("foreign host and aborted setup never scan or push, even after later hooks", async t => {
  const f = fixture(t, [child("child")]);
  await f.subscribe({ ...target, hostId: "remote" });
  const opening = f.subscribe();
  f.controller.abort();
  await opening;
  await f.fire();
  await f.tick(1000);
  assert.deepEqual([f.reads, f.events], [[], []]);
});

test("cursor snapshot includes other workspaces, deduplicates IDs and sorts by instant then id", async t => {
  const f = fixture(t, ({ page: { cursor } }) => cursor
    ? page([child("a"), child("b"), child("early", { workspaceId: undefined, createdAt: "2026-01-02T03:00:00+08:00" })])
    : page([child("b"), child("cross", { workspaceId: "elsewhere", status: "closed" })], "two"));
  await f.subscribe();
  assert.deepEqual(f.reads.map(r => r.page.cursor), [undefined, "two"]);
  assert.deepEqual(f.events[0].items.map(i => [i.id, i.workspaceId]),
    [["early", null], ["a", "ws"], ["b", "ws"], ["cross", "elsewhere"]]);
});

test("all six zero-side-effect hooks debounce for 150ms, isolate parents, push changes only and clear the last row", async t => {
  const rows = [child("child")];
  const f = fixture(t, rows);
  const names = ["agent.create.after", "agent.turn.before", "agent.turn.after",
    "agent.permission.after", "agent.close.after", "agent.archive.after"];
  assert.deepEqual([...f.hooks.keys()].sort(), [...names].sort());
  await f.subscribe();
  const other = [];
  await f.subscribe({ ...target, agentId: "other" }, { ...f.ctx, push: async e => other.push(e) });
  assert.deepEqual(other, [{ items: [] }]);
  await f.fire("agent.create.after", { background: false });
  await f.tick(60_000);
  assert.equal(f.reads.length, 2);
  for (const name of names) {
    await f.fire(name);
    await f.tick(120);
  }
  await f.tick(29);
  assert.equal(f.reads.length, 2);
  rows[0].status = "running";
  await f.tick(1);
  assert.equal(f.reads.length, 3);
  assert.deepEqual(f.events.map(e => e.items[0].status), ["idle", "running"]);
  rows[0].updatedAt = "changed but not displayed";
  await f.fire();
  await f.tick(150);
  assert.equal(f.events.length, 2);
  rows[0].pendingPermissions.push({});
  await f.fire("agent.permission.after");
  await f.tick(150);
  assert.equal(f.events[2].items[0].pendingPermissionsCount, 1);
  rows.splice(0);
  await f.fire("agent.archive.after", { parentAgentId: null });
  await f.tick(150);
  assert.deepEqual(f.events[3], { items: [] });
  assert.equal(other.length, 1);
  assert.equal(f.reads.length, 6);
});

test("a hook arriving before debounce expires suppresses stale in-flight snapshot push", async t => {
  const pending = Promise.withResolvers();
  let first = true;
  const f = fixture(t, () => {
    if (!first) return page([]);
    first = false;
    return pending.promise;
  });
  const setup = f.subscribe();
  await flush();
  await f.fire("agent.archive.after");
  pending.resolve(page([child("stale")]));
  await setup;
  assert.equal(f.events.length, 0);
  await f.tick(150);
  assert.deepEqual(f.events, [{ items: [] }]);
});

test("a hook during a slow snapshot schedules one fresh read without a stale push", async t => {
  const pending = Promise.withResolvers();
  let first = true;
  const f = fixture(t, () => {
    if (!first) return page([child("child", { status: "running" })]);
    first = false;
    return pending.promise;
  });
  const setup = f.subscribe();
  await flush();
  await f.fire();
  await f.tick(150);
  assert.equal(f.reads.length, 1);
  pending.resolve(page([child("child")]));
  await setup;
  await flush();
  assert.equal(f.reads.length, 2);
  assert.deepEqual(f.events.map(e => e.items[0].status), ["running"]);
});

test("a broken cursor cannot replace a complete snapshot, the next hook recovers", async t => {
  t.mock.method(console, "warn", () => {});
  let broken = false;
  const f = fixture(t, () => broken ? page([child("partial")], "repeat") : page([child("child")]));
  await f.subscribe();
  broken = true;
  await f.fire();
  await f.tick(150);
  assert.equal(f.reads.length, 3);
  assert.equal(f.events.length, 1);
  broken = false;
  await f.fire();
  await f.tick(150);
  assert.equal(f.reads.length, 4);
  assert.equal(f.events.length, 1);
});

for (const mode of ["abort", "cleanup", "dispose", "push failure"]) {
  test(mode + " releases listeners and cancels any pending debounce", async t => {
    const f = fixture(t, [child("child")]);
    let cleanup;
    if (mode === "push failure") {
      f.ctx.push = async () => { throw Error("disconnected"); };
      await assert.rejects(f.subscribe(), /disconnected/);
    } else {
      cleanup = await f.subscribe();
      await f.fire();
      if (mode === "abort") f.controller.abort();
      if (mode === "cleanup") cleanup();
      if (mode === "dispose") await f.life.dispose();
    }
    if (f.hooks.size) await f.fire();
    await f.tick(500);
    assert.equal(f.reads.length, 1);
    assert.ok(f.reads[0].signal.aborted);
    assert.equal(getEventListeners(f.ctx.signal, "abort").length, 0);
    cleanup?.();
    await f.life.dispose();
    assert.equal(f.hooks.size, 0);
  });
}

test("aborting during pagination prevents subsequent reads and any partial event", async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  const setup = f.subscribe();
  await flush();
  f.controller.abort();
  pending.resolve(page([child("child")], "next"));
  await setup;
  assert.equal(f.reads.length, 1);
  assert.equal(f.events.length, 0);
});

// Exercise the component's real JSX, subscription callback and press handlers.
function surface() {
  const props = { host: { id: target.hostId }, workspaceId: "ws", agentId: target.agentId };
  const opened = [], warnings = [], state = [];
  let index, receive;
  const layout = {
    workspaceId: "ws",
    open(...args) { opened.push(args); return { tabId: "tab" }; },
  };
  const { HiddenSubagentsPill } = loadPill({
    react: { useState(initial) {
      const key = index++;
      if (!(key in state)) state[key] = initial;
      return [state[key], value => { state[key] = value; }];
    } },
    "@getpaseo/plugin/client": {
      useWorkspaceLayout(id) { assert.equal(id, props.workspaceId); return layout; },
      useSubscription(c, input, callback) {
        assert.equal(c, contract);
        assert.deepEqual(input, target);
        receive = callback;
        return { status: "live" };
      },
    },
    "@getpaseo/plugin/client/ui": {
      ComposerPill: "pill", Modal: Object.assign(() => {}, { Content: "content" }),
      SettingsCard: "card", SettingsAction: "action",
      useToast: () => ({ show: message => warnings.push(message) }),
    },
  });
  const render = () => {
    index = 0;
    const element = HiddenSubagentsPill(props);
    const tree = element.type(element.props);
    if (tree === null) return null;
    const [pill, modal] = tree.props.children;
    return { pill: pill.props, actions: modal?.props.children.props.children.props.children.map(row => row.props) };
  };
  const update = (...items) => {
    receive(contract.event.parse({ items: items.map(a => ({ pendingPermissionsCount: 0, ...a })) }));
    return render();
  };
  return { render, update, layout, opened, warnings, key: patch => HiddenSubagentsPill({ ...props, ...patch }).key };
}

test("pill isolates host, workspace and parent, hides at zero and formats active and pending counts", () => {
  const { render, update, key } = surface();
  assert.equal(new Set([key(), key({ host: { id: "b" } }), key({ workspaceId: "b" }), key({ agentId: "b" })]).size, 4);
  assert.equal(render(), null);
  const idle = child("a"), closed = child("b", { status: "closed" });
  const running = child("c", { status: "running", pendingPermissionsCount: 1 });
  const starting = child("d", { status: "initializing" });
  const waiting = child("e", { pendingPermissionsCount: 2 });
  assert.equal(update(idle, closed).pill.label, "隐藏子任务 2");
  assert.equal(update(starting).pill.label, "隐藏子任务 1 · 1 运行中");
  assert.equal(update(idle, waiting).pill.label, "隐藏子任务 2 · 2 待审批");
  const { pill } = update(idle, running, starting, waiting);
  assert.equal(pill.icon, "EyeOff");
  assert.equal(pill.label, "隐藏子任务 4 · 3 运行中 · 3 待审批");
  pill.onPress();
  assert.equal(render().actions.length, 4);
  assert.equal(update(), null);
  assert.equal(update(idle).actions, undefined);
});

test("modal keeps live metadata, reveals only a local conversation and reports layout failures", () => {
  const { render, update, layout, opened, warnings } = surface();
  render();
  const local = child("123456789", { model: "model-x" });
  const other = child("other", { title: "另一工作区", workspaceId: "other" });
  update(local, other).pill.onPress();
  assert.equal(opened.length, 0);
  const { actions } = update({ ...local, status: "running", pendingPermissionsCount: 2 }, other);
  assert.equal(actions[0].label, "12345678");
  assert.equal(actions[0].hint, "运行中 · 2 待审批 · codex / model-x");
  assert.equal(actions[0].actionLabel, "打开对话");
  assert.equal(actions[1].label, "另一工作区");
  actions[1].onPress();
  assert.match(warnings[0], /其他工作区/);
  assert.deepEqual(opened, []);
  const original = layout.open;
  for (const fail of [() => { throw Error("closed"); }, () => ({ tabId: "" })]) {
    layout.open = fail;
    render().actions[0].onPress();
    assert.match(warnings.at(-1), /打开子任务对话失败/);
  }
  layout.open = original;
  render().actions[0].onPress();
  assert.deepEqual(opened, [[{ panelId: "paseo/agent", params: { agentId: local.id } }, { intent: "reveal" }]]);
  assert.equal(render().actions, undefined);
});
