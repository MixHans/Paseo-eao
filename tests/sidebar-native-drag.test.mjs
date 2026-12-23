import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { moveProjects, reorderWorkspaces } from "../client/sidebar-model.ts";
import { sidebarHostSettings } from "../shared/sidebar.ts";

// Exercise the actual hooks with a controllable timer, layout events and RN
// responder callbacks. No DOM, device, live settings or host connection.
const js = ts.transpileModule(readFileSync(new URL("../client/sidebar-native-drag.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, os = "android") {
  let timer, frame, appState;
  const hooks = [], dispose = [];
  let cursor = 0, dirty = false;
  const react = {
    useState(initial) {
      const index = cursor++;
      return [hooks[index] ??= initial, value => { dirty ||= hooks[index] !== value; hooks[index] = value; }];
    },
    useMemo(create) { return hooks[cursor++] ??= create(); },
    useLayoutEffect(effect, deps) {
      if (!deps || !hooks[cursor]) {
        const cleanup = effect();
        if (cleanup) dispose.push(cleanup);
      }
      hooks[cursor++] = true;
    },
  };
  const rn = {
    Platform: { OS: os },
    AppState: { addEventListener(_, fn) { appState = fn; return { remove() { appState = undefined; } }; } },
    PanResponder: { create: panHandlers => ({ panHandlers }) },
    Animated: {
      Value: class { constructor(value) { this.value = value; } setValue(value) { this.value = value; } },
      timing: (value, config) => ({ start() {
        assert.ok(config.useNativeDriver && config.duration > 0);
        value.setValue(config.toValue);
      } }),
    },
  };
  const api = {};
  Function("exports", "require", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", js)(
    api, name => name === "react" ? react : rn,
    (fn, ms) => { assert.equal(ms, 250); timer = fn; return 1; }, () => { timer = undefined; },
    fn => { frame = fn; return 1; }, () => { frame = undefined; },
  );
  const options = { keys: ["a", "b", "c"], enabled: true };
  const changes = [], scrolls = [];
  let host, items;
  function render() {
    cursor = 0;
    dirty = false;
    host = api.useNativeDragHost();
    const list = api.useNativeDragList({ ...options, dragHost: host, move: change => changes.push(change) });
    items = ["a", "b", "c"].map(key => api.useNativeDragItem(list, key));
    if (dirty) render(); // a layout effect cancelled the drag
  }
  render();
  const pan = host.handlers;
  const layout = (i, y, height) => items[i].onLayout({ nativeEvent: { layout: { y, height } } });
  layout(0, 0, 48);
  layout(1, 48, 120);
  layout(2, 168, 64);
  const event = (dy = 0, dx = 0, count = 1) =>
    ({ nativeEvent: { pageX: 60 + dx, pageY: 150 + dy, touches: Array(count).fill({}) } });
  t.after(() => {
    dispose.reverse().forEach(fn => fn());
    assert.ok(!timer && !frame && !appState);
  });
  return {
    changes, pan, event, layout, options, render, scrolls,
    get scroll() { return host.scrollProps; },
    get items() { return items; },
    offsets: () => items.map(item => item.style.transform[0].translateY.value),
    start(index) {
      assert.equal(pan.onStartShouldSetPanResponderCapture(event()), false);
      items[index].press.onPressIn(event());
    },
    lift() { const run = timer; timer = undefined; run?.(); render(); },
    grant(dy) {
      assert.ok(pan.onMoveShouldSetPanResponderCapture(event(dy)));
      pan.onPanResponderGrant(event(dy));
    },
    end() { pan.onTouchEnd(event(0, 0, 0)); render(); },
    background() { appState("background"); },
    frame() { const run = frame; frame = undefined; run?.(); },
  };
}

test("native tap, scroll and stationary hold do not reorder or leak a click", t => {
  const f = fixture(t);
  f.start(0);
  f.end();
  f.lift();
  assert.ok(f.scroll.scrollEnabled && !f.items[0].suppressClick());
  f.start(0);
  f.items[0].press.onPressOut();
  f.lift();
  assert.ok(f.scroll.scrollEnabled);
  f.start(0);
  f.scroll.onScroll({ nativeEvent: { contentOffset: { y: 10 } } });
  f.lift();
  assert.ok(f.scroll.scrollEnabled && f.items[0].suppressClick());
  for (const [dy, dx] of [[9, 0], [0, 9], [6, 6]]) {
    f.start(0);
    assert.equal(f.pan.onMoveShouldSetPanResponderCapture(f.event(dy, dx)), false);
    f.lift();
    assert.ok(f.scroll.scrollEnabled && f.items[0].suppressClick());
    f.end();
  }
  f.start(1);
  assert.equal(f.pan.onMoveShouldSetPanResponderCapture(f.event(8)), false);
  f.lift();
  assert.equal(f.scroll.scrollEnabled, false);
  assert.equal(f.items[1].style.transform[1].scale, 1.02);
  assert.ok(f.items[1].lifted && f.items[1].suppressClick());
  f.end();
  assert.ok(f.scroll.scrollEnabled && !f.items[1].lifted);
  f.start(1);
  assert.equal(f.items[1].suppressClick(), false);
  assert.deepEqual(f.changes, []);
});

test("native variable-height previews reverse and clamp, release saves once in the intended field", t => {
  let saved = sidebarHostSettings.schema.parse({});
  for (const field of ["projectOrder", "pinnedOrderByProject", "workspaceOrderByProject"]) {
    const f = fixture(t, field === "projectOrder" ? "ios" : "android");
    f.start(1);
    f.lift();
    f.grant(33);
    f.items[1].press.onPressOut(); // Pressable loses the responder to the parent.
    assert.deepEqual(f.offsets(), [0, 33, -120]);
    f.pan.onPanResponderMove(f.event(-500));
    assert.deepEqual(f.offsets(), [120, -48, 0]);
    assert.deepEqual(f.changes, []);
    f.pan.onPanResponderRelease();
    f.end();
    assert.deepEqual(f.offsets(), [0, 0, 0]);
    assert.ok(f.scroll.scrollEnabled);
    const keys = f.options.keys;
    assert.deepEqual(f.changes, [{ visible: keys, key: "b", anchor: "a", after: false }]);
    saved = field === "projectOrder" ? { ...saved, projectOrder: moveProjects([], keys, f.changes[0]) }
      : reorderWorkspaces(saved, field, "P", keys.map(key => ({ key })), f.changes[0]);
    saved = sidebarHostSettings.schema.parse(JSON.parse(JSON.stringify(saved)));
  }
  assert.deepEqual(saved, {
    projectOrder: ["b", "a", "c"], pinnedOrderByProject: { P: ["b", "a", "c"] },
    workspaceOrderByProject: { P: ["b", "a", "c"] },
  });
});

test("native interruptions restore scrolling and discard stale targets", t => {
  for (const interrupt of [
    f => f.pan.onPanResponderTerminate(), f => f.pan.onPanResponderReject(),
    f => f.pan.onTouchCancel(), f => f.pan.onTouchStart(f.event(0, 0, 2)),
    f => f.layout(1, 48, 130), f => f.background(),
    f => { f.options.keys = ["a", "c"]; }, f => { f.options.enabled = false; },
  ]) {
    const f = fixture(t);
    f.start(0);
    f.lift();
    f.grant(500);
    assert.deepEqual(f.offsets(), [184, -48, -48]);
    interrupt(f);
    f.render();
    assert.ok(f.scroll.scrollEnabled);
    f.end();
    assert.deepEqual(f.changes, []);
    assert.deepEqual(f.offsets(), [0, 0, 0]);
  }
});

test("native disabled lists retain measurements and edge scrolling stays inside the list", t => {
  const f = fixture(t);
  f.options.enabled = false;
  f.render();
  f.start(0);
  f.lift();
  assert.ok(f.scroll.scrollEnabled);
  f.end();
  f.options.enabled = true;
  f.render();
  f.scroll.ref.current = {
    getNativeScrollRef: () => ({ measureInWindow: fn => fn(0, 0, 320, 200) }),
    scrollTo: ({ y }) => f.scrolls.push(y),
  };
  f.scroll.onContentSizeChange(320, 800);
  f.start(0);
  f.lift();
  f.grant(50);
  for (let i = 0; i < 30; i++) f.frame();
  assert.equal(f.scrolls.at(-1), 134);
  f.pan.onPanResponderRelease();
  f.end();
  assert.equal(f.changes[0].anchor, "c");
  assert.equal(f.changes[0].after, true);
});
