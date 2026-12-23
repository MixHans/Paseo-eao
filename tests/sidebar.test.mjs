// Node 24: node --test tests/sidebar.test.mjs. No daemon or workspace is used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { openWorkspaceFolder, setWorkspaceReadState, sidebarDeviceSettings, sidebarHostSettings } from "../shared/sidebar.ts";
import { applyWorkspaceReadState } from "../server/host-client.ts";
import {
  composeOrder, indicatorFor, moveProjects, orderRows, readStamp, removeReleasedPins, reorderWorkspaces,
  resolveSort, sidebarQueries, visibleRows, workspaceClipboardPath,
} from "../client/sidebar-model.ts";

const prefs = sidebarDeviceSettings.schema.parse({ collapsedProjectKeys: ["P"], selectedProjectKeys: [] });
const make = (key, patch = {}) => ({
  ref: { key }, hostId: "host", project: { key: "P" }, name: key,
  indicator: "done", statusEnteredAt: "2026-12-01", createdAt: "2026-11-01", ...patch,
});
const query = (patch = {}) => sidebarQueries({ ...prefs, ...patch }, new Set(), new Set());

test("v1 device and host settings keep existing preferences and parse missing keys", () => {
  assert.deepEqual(prefs.collapsedProjectKeys, ["P"]);
  assert.equal(prefs.rowItems.services, true);
  assert.equal(prefs.showBackground, false);
  assert.equal(resolveSort(prefs), "manual");
  assert.equal(sidebarHostSettings.version, 1);
  assert.deepEqual(sidebarHostSettings.schema.parse({ projectOrder: ["B", "A"] }),
    { projectOrder: ["B", "A"], workspaceOrderByProject: {}, pinnedOrderByProject: {} });
  const legacy = { projectOrder: ["P"], workspaceOrderByProject: { P: ["b", "a"] } };
  assert.deepEqual(sidebarHostSettings.schema.parse(legacy), { ...legacy, pinnedOrderByProject: {} });
});

test("a drag preserves invisible slots and can be replayed against a new revision", () => {
  const stored = ["B", "offline", "hidden", "A"];
  const keys = ["A", "hidden", "B", "new"];
  const change = { visible: ["B", "A"], key: "A", anchor: "B", after: false };
  const result = moveProjects(stored, keys, change);
  assert.deepEqual(result, ["A", "offline", "hidden", "B", "new"]);
  assert.deepEqual(moveProjects(result, keys, change), result);
  assert.deepEqual(composeOrder(stored, ["new", "A", "B"]), ["new", "B", "A"]);
});

test("pin ordering is independent of manual, recent prompt and background visibility", () => {
  const entries = [
    make("old", { pinnedAt: "2026-12-01" }), make("A"),
    make("new", { pinnedAt: "2026-12-02" }), make("B", { lastPromptAt: "2026-12-02" }),
    make("background", { background: true }), make("leaving", { archivingAt: "2026-12-03" }),
  ];
  const { pins, rows } = query({ workspaceSort: "lastPrompt" });
  const list = q => entries.filter(q.where).sort(q.orderBy).map(w => w.name);
  assert.deepEqual(list(pins), ["new", "old"]);
  assert.deepEqual(list(rows), ["B", "A"]);
  assert.deepEqual(list(query({ showBackground: true }).rows), ["A", "B", "background"]);
  assert.equal(pins.groupBy(entries[0]), "P");
  assert.equal(query({ groupMode: "none" }).pins.groupBy(entries[0]),
    query({ groupMode: "none" }).pins.groupBy(make("other", { project: { key: "Q" } })));
});

test("new pins and re-pins lead by pinnedAt while stored rows keep their relative order", () => {
  const { pins } = query({ workspaceSort: "created" });
  const entries = [make("A", { pinnedAt: "2026-12-03" }), make("B", { pinnedAt: "2026-12-02" }),
    make("C", { pinnedAt: "2026-12-01" }), make("D", { pinnedAt: "2026-12-04" })];
  const natural = () => entries.filter(pins.where).sort(pins.orderBy).map(w => w.ref);
  const display = state => orderRows(natural(), state.pinnedOrderByProject.P).map(w => w.key);
  const state = sidebarHostSettings.schema.parse({
    pinnedOrderByProject: { P: ["C", "offline", "B"], Q: ["q"] }, workspaceOrderByProject: { P: ["B", "x"] },
  });
  assert.deepEqual(display(state), ["D", "A", "C", "B"]);
  entries[1].pinnedAt = null;
  const released = removeReleasedPins(state, new Set(["B"]));
  assert.deepEqual(display(released), ["D", "A", "C"]);
  assert.deepEqual(released.pinnedOrderByProject, { P: ["C", "offline"], Q: ["q"] });
  assert.equal(released.workspaceOrderByProject, state.workspaceOrderByProject);
  entries[1].pinnedAt = "2026-12-05";
  assert.deepEqual(display(released), ["B", "D", "A", "C"]);
});

test("replaying a pin move preserves hidden slots and rejects foreign anchors or sources", () => {
  const host = sidebarHostSettings.schema.parse({
    pinnedOrderByProject: { P: ["a", "hidden", "b"], Q: ["c"] },
    workspaceOrderByProject: { P: ["x", "y"] },
  });
  const refs = ["a", "b"].map(key => ({ key }));
  const change = { visible: ["a", "b"], key: "a", anchor: "b", after: true };
  const reorder = (settings, move) => reorderWorkspaces(settings, "pinnedOrderByProject", "P", refs, move);
  const next = reorder(host, change);
  assert.deepEqual(next.pinnedOrderByProject, { P: ["b", "hidden", "a"], Q: ["c"] });
  assert.deepEqual(reorder(next, change), next);
  assert.deepEqual(sidebarHostSettings.schema.parse(JSON.parse(JSON.stringify(next))), next);
  for (const foreign of ["x", "c", "hidden"]) {
    const visible = [...change.visible, foreign];
    assert.equal(reorder(host, { ...change, visible, key: foreign }), host);
    assert.equal(reorder(host, { ...change, visible, anchor: foreign }), host);
  }
});

test("group-dependent sorts and compact list do not treat a peek as a draggable row", () => {
  assert.equal(resolveSort({ ...prefs, groupMode: "status" }), null);
  assert.equal(resolveSort({ ...prefs, groupMode: "none" }), "created");
  const refs = Array.from({ length: 12 }, (_, i) => make(String(i)).ref);
  const status = new Map([["8", "running"]]);
  const short = visibleRows(refs, status, "9", false, false);
  assert.equal(short.leading.key, "9");
  assert.equal(short.items.length, 8);
  assert.equal(short.hidden, 3);
  assert.deepEqual(visibleRows(refs, status, "9", true, false).items, [refs[9]]);
});

test("copy path follows 563 for drive roots, UNC shares and POSIX directories", () => {
  assert.equal(workspaceClipboardPath("e:\\"), "E:/");
  assert.equal(workspaceClipboardPath("\\\\?\\e:\\测试 repo\\"), "E:/测试 repo");
  assert.equal(workspaceClipboardPath("\\\\?\\UNC\\host\\share\\dir\\"), "//host/share/dir");
  assert.equal(workspaceClipboardPath("/usr/local/"), "/usr/local");
  assert.equal(workspaceClipboardPath("/"), "/");
});

test("folder validation and file manager launch inputs are mutually exclusive", () => {
  const launch = { hostId: "local", workspaceId: "w" };
  const validate = { hostId: "local", validateWorkspaceId: "w", expectedDirectory: "/workspace" };
  assert.deepEqual(openWorkspaceFolder.input.parse(launch), launch);
  assert.deepEqual(openWorkspaceFolder.input.parse(validate), validate);
  assert.equal(openWorkspaceFolder.input.safeParse({ ...launch, ...validate }).success, false);
  assert.equal(openWorkspaceFolder.input.safeParse({ ...validate, expectedDirectory: "" }).success, false);
});

test("read acknowledgements cannot clear a later attention event", () => {
  const done = make("a");
  const attention = make("a", { indicator: "attention" });
  const marked = { ...prefs, unread: { a: readStamp(done) } };
  assert.equal(indicatorFor(done, marked), "attention");
  assert.equal(indicatorFor({ ...done, indicator: "running" }, marked), "running");
  const read = { ...prefs, read: { a: readStamp(attention) } };
  assert.equal(indicatorFor(attention, read), "done");
  assert.equal(indicatorFor({ ...attention, statusEnteredAt: "2026-12-21" }, read), "attention");
});

test("host read RPC can chain a quick reversal and will not clear a newer event", async () => {
  const calls = [];
  let record = { id: "fake", status: "done", statusEnteredAt: "A", lastUserMessageAt: "old" };
  const host = {
    fetchWorkspace: async () => record,
    getLastServerInfoMessage: () => ({ features: { workspaceMarkUnread: true } }),
    markWorkspaceUnread: async id => {
      calls.push(["mark", id]);
      record = { ...record, status: "attention", statusEnteredAt: "B" };
    },
    clearWorkspaceAttention: async id => {
      calls.push(["clear", id]);
      record = { ...record, status: "done", statusEnteredAt: "C" };
    },
  };
  const send = (unread, event) => applyWorkspaceReadState(host, setWorkspaceReadState.input.parse({
    hostId: "fake-host", workspaceId: "fake", unread, ...event,
  }));
  const changed = await send(true, { expectedStatus: "done", expectedStatusEnteredAt: "A" });
  const ack = setWorkspaceReadState.output.parse({ ok: true, changed });
  assert.deepEqual(ack.changed, { expectedStatus: "attention", expectedStatusEnteredAt: "B", expectedLastUserMessageAt: "old" });
  await assert.rejects(send(false, { ...ack.changed, expectedLastUserMessageAt: "older" }), /新消息/);
  assert.deepEqual(calls, [["mark", "fake"]]);
  assert.deepEqual(await send(false, ack.changed), { expectedStatus: "done", expectedStatusEnteredAt: "C", expectedLastUserMessageAt: "old" });
  record = { ...record, status: "attention", statusEnteredAt: "D" };
  await assert.rejects(send(false, ack.changed), /状态已更新/);
  record = { ...record, status: "failed" };
  await send(false, { expectedStatus: "failed", expectedStatusEnteredAt: "D" });
  host.getLastServerInfoMessage = () => ({});
  await assert.rejects(send(true, { expectedStatus: "done" }), /不支持/);
  assert.deepEqual(calls, [["mark", "fake"], ["clear", "fake"], ["clear", "fake"]]);
});

test("a missing confirmation or intervening prompt is not a successful read receipt", async () => {
  const before = { id: "fake", status: "attention", lastUserMessageAt: "old" };
  for (const fresh of [before, { ...before, status: "done", lastUserMessageAt: "new" }]) {
    let cleared = false;
    const host = {
      fetchWorkspace: async () => cleared ? fresh : before,
      clearWorkspaceAttention: async () => { cleared = true; },
    };
    await assert.rejects(applyWorkspaceReadState(host, { workspaceId: "fake", unread: false }), /已变化/);
  }
});

// Exercise the production hook using a frame and observer delivered in Chromium order.
function dragFixture(source = "projects", index = 0, distance = 128) {
  const layout = [];
  const hooks = {
    useMemo: fn => fn(), useRef: current => ({ current }), useLayoutEffect: fn => layout.push(fn),
  };
  const js = ts.transpileModule(readFileSync(new URL("../client/web.ts", import.meta.url), "utf8"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const web = {};
  Function("exports", "require", js)(web, name => {
    if (name === "react") return hooks;
    if (name === "react-native") return { Platform: { OS: "web" } };
    throw new Error(name);
  });
  let frame, resized;
  const win = Object.assign(new EventTarget(), {
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: cb => { frame = cb; return 1; },
    cancelAnimationFrame: () => { frame = undefined; },
    ResizeObserver: class {
      constructor(callback) { resized = callback; }
      observe() {}
      disconnect() { resized = undefined; }
    },
  });
  const ownerDocument = Object.assign(new EventTarget(), { defaultView: win });
  const node = top => Object.assign(new EventTarget(), {
    style: {}, ownerDocument, offsetHeight: 128,
    contains(target) { return this === target; },
    getBoundingClientRect() {
      const height = this.offsetHeight * (this.style.transform?.includes("scale(1.02)") ? 1.02 : 1);
      return { top, bottom: top + height, height };
    },
  });
  const group = (keys, top, scope) => {
    const moves = [];
    const drag = web.useProjectDrag(keys, true, move => moves.push(move), "#eee", "#ccc", false, scope);
    const root = drag.root.current = node(top);
    const sections = keys.map((key, i) => node(top + 128 * i));
    const handles = keys.map((key, i) => node(top + 128 * i));
    keys.forEach((key, i) => {
      drag.section(key, sections[i]);
      drag.handle(key, handles[i]);
    });
    return { drag, moves, root, sections, handles };
  };
  const groups = {
    projects: group(["A", "B"], 0, "project"),
    pins: group(["p", "q"], 30, "workspace"),
    ordinary: group(["x", "y"], 300, "workspace"),
  };
  const { drag, moves, root, sections, handles } = groups[source];
  const cleanup = layout.map(fn => fn());
  const send = (listener, type, clientY) => {
    const event = Object.assign(new Event(type), {
      button: 0, buttons: 1, clientX: 40, clientY, pointerType: "mouse", pointerId: 1, isPrimary: true,
    });
    Object.defineProperty(event, "target", { value: handles[index] });
    listener.dispatchEvent(event);
  };
  const start = handles[index].getBoundingClientRect().top + 10;
  // The outer capture listener runs before the target's own nested list.
  send(groups.projects.root, "pointerdown", start);
  if (source !== "projects") send(root, "pointerdown", start);
  send(win, "pointermove", start + distance);
  frame(16);
  return {
    win, handle: handles[index], a: sections[index], moves, drag, groups, resize: () => resized(), drop: () => send(win, "pointerup", start + distance),
    dispose: () => cleanup.forEach(fn => fn?.()),
  };
}

test("first ResizeObserver delivery after the scale transform keeps the drag alive", () => {
  const f = dragFixture();
  try {
    assert.equal(f.a.getBoundingClientRect().height, 130.56);
    f.resize();
    assert.ok(f.drag.dragging());
    f.drop();
    assert.deepEqual(f.moves, [{ visible: ["A", "B"], key: "A", anchor: "B", after: true }]);
  } finally { f.dispose(); }
});

test("an actual layout change during a drag cancels the drop", () => {
  const f = dragFixture();
  try {
    f.a.offsetHeight = 176;
    f.resize();
    f.drop();
    assert.equal(f.drag.dragging(), false);
    assert.deepEqual(f.moves, []);
  } finally { f.dispose(); }
});

test("dragging past the divider keeps the preview, drop and saved order in the source list", () => {
  let state = sidebarHostSettings.schema.parse({ projectOrder: ["A", "B"] });
  for (const [source, index, distance, field, keys] of [
    ["pins", 0, 900, "pinnedOrderByProject", ["p", "q"]],
    ["ordinary", 1, -900, "workspaceOrderByProject", ["x", "y"]],
  ]) {
    const f = dragFixture(source, index, distance);
    try {
      f.resize();
      assert.ok(f.drag.dragging());
      assert.ok(f.a.style.transform.includes("translate3d(0px," + Math.sign(distance) * 128 + "px,0)"));
      for (const [name, group] of Object.entries(f.groups)) {
        if (name !== source) assert.equal(group.drag.dragging(), false);
      }
      f.drop();
      assert.deepEqual(f.moves, [{ visible: keys, key: keys[index], anchor: keys[1 - index], after: !index }]);
      for (const [name, group] of Object.entries(f.groups)) {
        if (name !== source) assert.deepEqual(group.moves, []);
      }
      state = reorderWorkspaces(state, field, "A", keys.map(key => ({ key })), f.moves[0]);
    } finally { f.dispose(); }
  }
  assert.deepEqual(state, {
    projectOrder: ["A", "B"], pinnedOrderByProject: { A: ["q", "p"] }, workspaceOrderByProject: { A: ["y", "x"] },
  });
});

test("drag cancellation only consumes the matching pointer click on the source handle", () => {
  const f = dragFixture();
  try {
    const click = (node, type, patch = {}) => {
      const event = Object.assign(new Event(type, { cancelable: true }), {
        button: 0, pointerId: 1, pointerType: "mouse", detail: 1, ...patch,
      });
      return node.dispatchEvent(event);
    };
    for (const type of ["click", "selectstart", "contextmenu", "dragstart"]) assert.ok(click(f.win, type));
    assert.ok(click(f.win, "keydown", { key: "Escape" }));
    assert.equal(f.drag.dragging(), false);
    assert.ok(click(f.win, "click"));
    assert.ok(click(f.handle, "click", { pointerId: 2 }));
    assert.ok(click(f.handle, "click", { detail: 0 }));
    assert.ok(click(f.groups.projects.handles[1], "click"));
    f.drop();
    assert.equal(click(f.handle, "click"), false);
    assert.ok(click(f.handle, "click"));
  } finally { f.dispose(); }
});

function loadClient(source, imports, timeout = setTimeout, clear = clearTimeout) {
  const fileName = "../" + source;
  const js = ts.transpileModule(readFileSync(new URL(fileName, import.meta.url), "utf8"), {
    fileName,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  Function("exports", "require", "setTimeout", "clearTimeout", js)(exports, name => imports[name] ?? {}, timeout, clear);
  return exports;
}

const reactNative = { Platform: { OS: "web" }, StyleSheet: { create: value => value } };
const flush = () => new Promise(resolve => setImmediate(resolve));

test("done has no dot and custom themes use contrast independently of success color", () => {
  const { sidebarPalette, StatusMark } = loadClient("client/sidebar-status.tsx", { "react-native": reactNative });
  const base = { border: "#101010", surface0: "#010101", foreground: "#fafafa", statusSuccess: "#0099aa" };
  const dark = sidebarPalette({ colors: base });
  assert.equal(dark.dark, true);
  assert.equal(StatusMark({ indicator: "done", kind: "directory", palette: dark }), null);
  const light = sidebarPalette({ colors: { ...base, surface0: "rgb(253, 253, 253)", foreground: "#333", statusSuccess: "#6cb17b" } });
  assert.equal(light.dark, false);
});

test("owned feeds isolate hosts, replay snapshots, reject stale pages and only notify changed rows", async () => {
  const subscriptions = new Map(), requests = [];
  const stalePage = Promise.withResolvers();
  const page = (entries, nextCursor) => ({ entries, pageInfo: { nextCursor } });
  const getPaseoClient = host => ({ workspaces: {
    async list({ filter, page: { cursor } }) {
      requests.push([host, filter.includeBackground, cursor]);
      if (cursor === "first") return stalePage.promise;
      if (cursor === "second") return page([{ id: "row", waitingOn: 99 }, { id: "deleted", waitingOn: 99 }]);
      const subscription = {
        subscribe(observer) {
          subscription.observer = observer;
          observer.snapshot(page([{ id: "gone" }, { id: "row", waitingOn: 3 }], host === "one" ? "first" : undefined));
          return () => { subscription.stopped = true; };
        },
        async release() { subscription.released = true; },
      };
      subscriptions.set(host, subscription);
      return { subscription };
    },
  } });
  const directory = loadClient("client/sidebar-meta.tsx", {
    "react-native": reactNative, react: { createContext: () => ({}) },
    "@getpaseo/plugin/client": { getPaseoClient },
  }).createDirectory();
  const errors = [], changes = [];
  const unlisten = directory.subscribe("one", "row", () => changes.push("row"));
  const stopA = directory.watch("one", false, e => errors.push(e));
  const stopB = directory.watch("two", true, e => errors.push(e));
  await flush();
  const first = subscriptions.get("one");
  const { observer } = first;
  const read = (id, hostId = "one") => directory.read({ hostId, id });
  const upsert = waitingOn => observer.update({ type: "workspace_update", payload: {
    kind: "upsert", workspace: { id: "row", waitingOn },
  } });
  const row = read("row");
  upsert(3);
  assert.equal(read("row"), row);
  assert.deepEqual(changes, ["row"]);
  observer.snapshot(page([], "second"));
  upsert(4);
  observer.update({ type: "workspace_update", payload: { kind: "remove", id: "deleted" } });
  stalePage.resolve(page([{ id: "stale" }]));
  await flush();
  assert.deepEqual(changes, ["row", "row"]);
  assert.equal(read("row").waiting, 4);
  assert.equal(read("row", "two").waiting, 3);
  for (const id of ["gone", "stale", "deleted"]) assert.equal(read(id), undefined);
  assert.ok(requests.every(([host, include]) => include === (host === "two")));
  unlisten();
  observer.error(new Error("disconnected"));
  assert.equal(errors.length, 1);
  assert.equal(read("row"), undefined);
  stopA();
  upsert(5);
  assert.equal(read("row"), undefined);
  stopB();
  for (const stream of subscriptions.values()) assert.ok(stream.stopped && stream.released);
});

test("subagent tabs only open for a live parent on the same host and retry failures without duplicate opens", async () => {
  const timers = new Set();
  const contribute = loadClient("index.client.tsx", {}, callback => {
    timers.add(callback);
    return callback;
  }, callback => timers.delete(callback)).default;
  let publish;
  const opens = [];
  const registration = () => () => {};
  let fail = true;
  const tabs = [{ panelId: "paseo/agent", params: { agentId: "parent" } }];
  const cleanup = contribute({
    addScreen: registration, addSidebarHeaderItem: registration, addSidebarFooterItem: registration,
    addComposerPillItem: registration, addSidebarView: registration,
    subscribe: (_, __, listener) => { publish = listener; return () => {}; },
    paseo: { hosts: { list: async () => ({ self: { serverId: "one" } }) } },
    workspaceLayout: workspaceId => ({
      workspaceId,
      get: () => ({ tabs }),
      open: (target, options) => {
        if (fail) throw Error("busy");
        opens.push([target, options]);
        return { tabId: "tab" };
      },
    }),
  });
  const event = { hostId: "one", workspaceId: "w", parentServerId: "one", parentAgentId: "parent", agentId: "child" };
  publish({ ...event, parentServerId: "other" });
  publish({ ...event, hostId: "other", parentServerId: null });
  await flush();
  assert.equal(timers.size, 0);
  publish(event);
  publish(event);
  await flush();
  for (let i = 0; i < 3; i++) {
    assert.equal(timers.size, 1);
    const [tick] = timers;
    timers.clear();
    tick();
    await flush();
  }
  assert.equal(timers.size, 0);
  assert.deepEqual(opens, []);
  fail = false;
  publish(event);
  await flush();
  publish(event);
  tabs.push({ panelId: "paseo/agent", params: { agentId: "already" } });
  publish({ ...event, agentId: "already" });
  publish({ ...event, agentId: "no-parent", parentAgentId: "missing" });
  await flush();
  assert.deepEqual(opens, [[{ panelId: "paseo/agent", params: { agentId: "child" } }, { intent: "background" }]]);
  assert.equal(timers.size, 1);
  publish({ ...event, agentId: "late" });
  cleanup();
  await flush();
  assert.equal(timers.size, 0);
  assert.equal(opens.length, 1);
});
