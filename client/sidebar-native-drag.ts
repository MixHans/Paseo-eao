import { useLayoutEffect, useMemo, useState } from "react";
import {
  Animated, AppState, PanResponder, Platform,
  type GestureResponderEvent, type LayoutChangeEvent, type ScrollView, type ScrollViewProps,
} from "react-native";
import type { ProjectMove } from "./sidebar-model";

const HOLD_MS = 250;
const SLOP = 8;

type Slot = {
  key: string;
  y: number;
  height: number;
  offset: Animated.Value;
};
type List = {
  keys: readonly string[];
  slots: Map<string, Slot>;
  move: (change: ProjectMove) => void;
};
type Gesture = {
  list: List;
  slots: Slot[];
  from: number;
  target: number;
  startX: number;
  startY: number;
  fingerY: number;
  startScroll: number;
  active: boolean;
};

// Layout boxes include the row's bottom padding and are local to one list.
// Cross the next sibling's midpoint with the moving edge. This also works
// for an expanded project next to a much shorter collapsed one.
function preview(g: Gesture, delta: number) {
  const { slots, from } = g;
  const source = slots[from], last = slots[slots.length - 1];
  const dy = Math.max(slots[0].y - source.y,
    Math.min(delta, last.y + last.height - source.y - source.height));
  source.offset.setValue(dy);
  let target = from;
  if (dy > 0) {
    const bottom = source.y + source.height + dy;
    while (target + 1 < slots.length && bottom > slots[target + 1].y + slots[target + 1].height / 2) target++;
  } else {
    const top = source.y + dy;
    while (target > 0 && top < slots[target - 1].y + slots[target - 1].height / 2) target--;
  }
  if (target === g.target) return;
  for (let i = Math.min(target, g.target); i <= Math.max(target, g.target); i++) {
    if (i === from) continue;
    const shift = i > from && i <= target ? -source.height : i < from && i >= target ? source.height : 0;
    Animated.timing(slots[i].offset, { toValue: shift, duration: 150, useNativeDriver: true }).start();
  }
  g.target = target;
}

// One responder above the ScrollView, shared by the three kinds of list.
// Only a handle's Pressable can arm it. The menu, + and nested links have
// their own Pressables, so touching them never starts the hold timer.
function createHost(setLocked: (locked: boolean) => void) {
  let gesture: Gesture | undefined;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let blocked = false;
  const scroll = { current: null as ScrollView | null };
  let offset = 0, content = 0, top = 0, height = 0;
  let frame: number | undefined;

  function finish(commit = false) {
    const g = gesture;
    if (!g) return;
    gesture = undefined;
    clearTimeout(hold);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (!g.active) return;
    setLocked(false);
    // setValue also stops any in-flight sibling animation.
    for (const slot of g.slots) slot.offset.setValue(0);
    if (commit && g.from !== g.target) {
      g.list.move({
        visible: g.slots.map(s => s.key), key: g.slots[g.from].key,
        anchor: g.slots[g.target].key, after: g.target > g.from,
      });
    }
  }

  function cancel() {
    if (gesture) blocked = true;
    finish();
  }

  // Programmatic edge scrolling remains available while touch scrolling
  // is locked. Never scroll farther than the source list can move.
  function paint(g: Gesture) {
    const dy = g.fingerY - g.startY;
    const delta = dy + offset - g.startScroll;
    preview(g, delta);
    if (!height || !scroll.current) return;
    const edge = Math.min(56, height / 5);
    const depth = dy > SLOP ? Math.max(0, g.fingerY - top - height + edge)
      : dy < -SLOP ? Math.min(0, g.fingerY - top - edge) : 0;
    if (!depth) {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      return;
    }
    if (frame !== undefined) return;
    const source = g.slots[g.from], last = g.slots[g.slots.length - 1];
    const room = depth < 0 ? source.y + delta - g.slots[0].y
      : last.y + last.height - source.y - source.height - delta;
    const speed = Math.min(1, Math.abs(depth) / edge) * 10;
    const step = Math.sign(depth) * Math.min(speed, Math.max(0, room));
    const next = Math.max(0, Math.min(content - height, offset + step));
    if (Math.abs(next - offset) < 0.5) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (gesture !== g) return;
      offset = next;
      scroll.current?.scrollTo({ y: next, animated: false });
      paint(g);
    });
  }

  function begin(list: List, slot: Slot, { nativeEvent: e }: GestureResponderEvent) {
    if (blocked || gesture || e.touches.length !== 1 || list.keys.length < 2) return;
    const slots = list.keys.flatMap(key => {
      const item = list.slots.get(key);
      return item && item.height > 0 ? [item] : [];
    });
    const from = slots.indexOf(slot);
    if (from < 0 || slots.length < 2) return;
    const g: Gesture = {
      list, slots, from, target: from, active: false,
      startX: e.pageX, startY: e.pageY, fingerY: e.pageY, startScroll: offset,
    };
    gesture = g;
    hold = setTimeout(() => {
      if (gesture !== g) return;
      g.active = true;
      blocked = true;
      setLocked(true);
      height = 0;
      scroll.current?.getNativeScrollRef?.()?.measureInWindow?.((_x, y, _w, h) => {
        if (gesture !== g) return;
        top = y;
        height = h;
        paint(g);
      });
    }, HOLD_MS);
  }

  function move({ nativeEvent: e }: GestureResponderEvent) {
    const g = gesture;
    if (!g) return;
    if (e.touches.length !== 1) return cancel();
    if (!g.active) {
      if (Math.hypot(e.pageX - g.startX, e.pageY - g.startY) > SLOP) cancel();
      return;
    }
    g.fingerY = e.pageY;
    paint(g);
  }

  const pan = PanResponder.create({
    onStartShouldSetPanResponderCapture: ({ nativeEvent }) => {
      if (nativeEvent.touches.length === 1) {
        finish();
        blocked = false;
      } else cancel();
      return false;
    },
    onMoveShouldSetPanResponderCapture: event => {
      if (!gesture?.active) move(event);
      return !!gesture?.active;
    },
    // PanResponder resets dy on grant. Use pageY from the original press
    // so even a single move followed immediately by release is counted.
    onPanResponderGrant: move,
    onPanResponderStart: event => {
      if (event?.nativeEvent?.touches && event.nativeEvent.touches.length !== 1) cancel();
    },
    onPanResponderMove: move,
    onPanResponderRelease: event => {
      if (event?.nativeEvent?.touches?.length) cancel();
      else finish(true);
    },
    onPanResponderTerminationRequest: () => !gesture?.active,
    onPanResponderReject: cancel,
    onPanResponderTerminate: cancel,
  });
  const scrollProps: ScrollViewProps = {
    scrollEventThrottle: 16,
    onContentSizeChange: (_width, h) => { content = h; },
    onScroll: ({ nativeEvent }) => {
      if (gesture?.active) return;
      offset = nativeEvent.contentOffset.y;
      if (gesture && Math.abs(offset - gesture.startScroll) > SLOP) cancel();
    },
    onScrollBeginDrag: cancel,
  };
  return {
    begin, cancel,
    // Pressable also fires press-out when PanResponder takes ownership.
    // Only a pending hold should be disarmed by losing the press.
    pressOut: (slot: Slot) => {
      if (gesture && !gesture.active && gesture.slots[gesture.from] === slot) finish();
    },
    cancelList: (list: List) => { if (gesture?.list === list) cancel(); },
    lifted: (slot: Slot) => !!gesture?.active && gesture.slots[gesture.from] === slot,
    suppressClick: () => blocked,
    handlers: {
      ...pan.panHandlers,
      // Once this view owns the responder it may no longer receive capture
      // negotiation for a second finger, but raw touches still bubble here.
      onTouchStart: ({ nativeEvent }: GestureResponderEvent) => {
        if (nativeEvent.touches.length > 1) cancel();
      },
      // A stationary hold has no move to transfer the responder from Pressable.
      onTouchEnd: ({ nativeEvent }: GestureResponderEvent) => {
        if (nativeEvent.touches.length) cancel();
        else finish(true);
      },
      onTouchCancel: cancel,
    },
    scrollProps: { ...scrollProps, ref: scroll },
  };
}

export function useNativeDragHost() {
  const [locked, setLocked] = useState(false);
  const host = useMemo(() => Platform.OS === "web" ? null : createHost(setLocked), []);
  useLayoutEffect(() => {
    if (!host) return;
    const sub = AppState.addEventListener("change", state => { if (state !== "active") host.cancel(); });
    return () => { sub.remove(); host.cancel(); };
  }, [host]);
  return host && {
    host, handlers: host.handlers,
    scrollProps: {
      ...host.scrollProps, scrollEnabled: !locked,
      // Keep the transformed source visible as its original slot leaves the viewport.
      removeClippedSubviews: locked ? false : undefined,
    },
  };
}

export type DragListOptions = {
  dragHost: ReturnType<typeof useNativeDragHost>;
  keys: readonly string[];
  enabled: boolean;
  move: (change: ProjectMove) => void;
};

export function useNativeDragList({ dragHost, keys, enabled, move }: DragListOptions) {
  const host = dragHost!.host;
  const list = useMemo<List>(() => ({ keys: [], slots: new Map(), move }), [host]);
  useLayoutEffect(() => {
    const next = enabled ? keys : [];
    if (list.keys.length !== next.length || next.some((key, i) => key !== list.keys[i])) host.cancelList(list);
    list.keys = next;
    list.move = move;
  });
  useLayoutEffect(() => () => host.cancelList(list), [host, list]);
  return useMemo(() => ({ list, host }), [list, host]);
}

export function useNativeDragItem(native: ReturnType<typeof useNativeDragList> | undefined, key?: string) {
  const slot = useMemo(() => native && key
    ? { key, height: 0, y: 0, offset: new Animated.Value(0) } : undefined, [native, key]);
  useLayoutEffect(() => {
    if (!native || !slot) return;
    const { list, host } = native;
    list.slots.set(slot.key, slot);
    return () => {
      host.cancelList(list);
      list.slots.delete(slot.key);
    };
  }, [native, slot]);
  if (!native || !slot) return { lifted: false, suppressClick: () => false };
  const { host, list } = native;
  const lifted = host.lifted(slot);
  return {
    lifted, suppressClick: host.suppressClick,
    onLayout: ({ nativeEvent: { layout } }: LayoutChangeEvent) => {
      if (slot.y === layout.y && slot.height === layout.height) return;
      host.cancelList(list);
      slot.y = layout.y;
      slot.height = layout.height;
    },
    press: {
      onPressIn: (event: GestureResponderEvent) => host.begin(list, slot, event),
      onPressOut: () => host.pressOut(slot),
    },
    style: {
      zIndex: lifted ? 1000 : 0,
      transform: [{ translateY: slot.offset }, { scale: lifted ? 1.02 : 1 }],
    },
  };
}
