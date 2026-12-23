import { useLayoutEffect, useMemo, useRef } from "react";
import { Platform, type View } from "react-native";
import type { ProjectMove } from "./sidebar-model";

// Keep the client build free of lib.dom and the native path free of DOM calls.
type Point = { clientX: number; clientY: number };
type Pointer = Point & {
  type: string;
  target: unknown;
  button: number;
  buttons?: number;
  key?: string;
  detail?: number;
  repeat?: boolean;
  touches?: ArrayLike<Point>;
  pointerType: string;
  isPrimary: boolean;
  pointerId: number;
  preventDefault(): void;
  stopImmediatePropagation(): void;
};
type ResizeObserverLike = {
  observe(target: Element): void;
  disconnect(): void;
};
type ResizeObserverCtor = new (callback: () => void) => ResizeObserverLike;
type Listener = (event: Pointer) => void;
type Target = {
  addEventListener(name: string, listener: Listener, capture: boolean | { capture: boolean; passive: boolean }): void;
  removeEventListener(name: string, listener: Listener, capture: boolean | { capture: boolean }): void;
};
type Animation = { startTime: number; cancel(): void };
type Browser = Target & {
  innerHeight: number;
  innerWidth: number;
  ResizeObserver?: ResizeObserverCtor;
  matchMedia(query: string): { matches: boolean };
  getComputedStyle(el: Element): { overflowY: string };
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  cancelAnimationFrame(id: number): void;
};
type DocumentLike = Target & {
  defaultView: Browser;
  hidden?: boolean;
};
type Element = Target & {
  contains(target: unknown): boolean;
  setAttribute(name: string, value: string): void;
  showPopover?(): void;
  hidePopover?(): void;
  getBoundingClientRect(): { top: number; right: number; height: number; bottom: number };
  ownerDocument: DocumentLike;
  parentElement: Element | null;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  offsetHeight: number;
  setPointerCapture(id: number): void;
  hasPointerCapture(id: number): boolean;
  releasePointerCapture(id: number): void;
  style: Record<string, string>;
  animate?(frames: { transform: string; opacity?: number }[], options: {
    duration: number; easing: string; iterations?: number;
  }): Animation;
};

function element(ref: View | null) {
  if (Platform.OS !== "web" || !ref) return null;
  // 0.22.3 Web modules 789, 177, 195–197 forward the real DOM node and
  // augment it with measure(). Reject other kinds of ref before attaching.
  const node = ref as unknown as Element;
  return typeof node.getBoundingClientRect === "function" && typeof node.contains === "function"
    ? node : null;
}

export async function copyWebText(text: string): Promise<void> {
  const clipboard = Platform.OS === "web"
    ? (globalThis as { navigator?: { clipboard?: { writeText(value: string): Promise<void> } } }).navigator?.clipboard
    : undefined;
  if (!clipboard?.writeText) throw new Error("当前客户端无法访问剪贴板。");
  await clipboard.writeText(text);
}

type DesktopHost = {
  invoke?(command: "desktop_daemon_status"): Promise<{ serverId?: string }>;
  editor?: {
    listTargets(input: { workspacePath?: string }): Promise<{ id: string; kind: string }[]>;
    openTarget(input: { editorId: string; workspacePath: string }): Promise<void>;
  };
};

function desktopHost() {
  if (Platform.OS !== "web") return;
  const { window } = globalThis as { window?: { paseoDesktop?: DesktopHost } };
  const desktop = window?.paseoDesktop;
  return desktop && typeof desktop === "object" ? desktop : undefined;
}

function desktopEditor(desktop: DesktopHost | undefined) {
  const editor = desktop?.editor;
  return typeof editor?.listTargets === "function" && typeof editor.openTarget === "function"
    ? editor : undefined;
}

// Modules 2634–2636 only expose local paths to Electron. Without an editor
// bridge the RPC can only open a workspace owned by this plugin installation.
export async function folderHostId(getRpcHost: () => Promise<string>) {
  const desktop = desktopHost();
  const editor = desktopEditor(desktop);
  if (!desktop?.invoke && !editor) return getRpcHost();
  const local = (await desktop?.invoke?.("desktop_daemon_status"))?.serverId?.trim();
  if (!local) throw new Error("无法确认桌面端的本地主机。");
  if (editor) return local;
  return await getRpcHost() === local ? local : undefined;
}

// Modules 3861 and 2637 list global targets with {} and pass the directory
// only to openTarget. Propagate bridge failures so one click cannot open twice.
export async function openInFileManager(
  hostId: string, verifyDirectory: () => Promise<string | undefined>, fallback: () => Promise<{ ok: true }>,
) {
  const editor = desktopEditor(desktopHost());
  if (!editor) {
    if ((await fallback())?.ok !== true) throw new Error("主机未确认文件管理器已启动。");
    return "rpc";
  }
  // Keep the real path for diagnostics even if target discovery fails. The
  // desktop bridge takes a native path, with no URI encoding or shell quoting.
  const workspacePath = await verifyDirectory();
  if (!workspacePath || workspacePath.trim() !== workspacePath) throw new Error("工作区没有可用的目录。");
  const target = (await editor.listTargets({})).find(item => item.kind === "file-manager");
  if (!target?.id) throw new Error("桌面端未找到可用的文件管理器。");
  const desktop = desktopHost();
  const local = (await desktop?.invoke?.("desktop_daemon_status"))?.serverId?.trim();
  if (!local || local !== hostId || desktopEditor(desktopHost()) !== editor) {
    throw new Error("桌面端的本地主机已改变。");
  }
  await editor.openTarget({ editorId: target.id, workspacePath });
  return "desktop";
}

// Web AnchoredSurface (1395) plays this once per mounted page.
export function revealMenu(ref: View | null) {
  const node = element(ref);
  if (!node || node.ownerDocument.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  node.animate?.([{ opacity: 0, transform: "scale(0.97)" }, { opacity: 1, transform: "scale(1)" }],
    { duration: 150, easing: "linear" });
}

export function spin(ref: View | null) {
  const node = element(ref);
  if (!node?.animate) return;
  const animation = node.animate(
    [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
    { iterations: Infinity, duration: 900, easing: "steps(27)" },
  );
  animation.startTime = 0.0025;
  return () => animation.cancel();
}

export function touchBrowser() {
  return Platform.OS === "web" &&
    !!(globalThis as { matchMedia?: Browser["matchMedia"] }).matchMedia?.("(hover: none) and (pointer: coarse)").matches;
}

const translate = (y: number) => "translate3d(0px," + Math.round(y) + "px,0)";
const stopClick: Listener = event => {
  event.preventDefault();
  event.stopImmediatePropagation();
};

function scrollParent(node: Element, win: Browser) {
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (/auto|scroll/.test(win.getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

function center(node: Element) {
  const box = node.getBoundingClientRect();
  return box.top + box.height / 2;
}

// SidebarDragSequence (3868) has a separate activation target inside each
// sortable wrapper. The project handle covers its header only. Each nested
// workspace list supplies only its own row handles, never the adjacent list
// or menu buttons.
function createDrag() {
  const root = { current: null as View | null };
  const sections = new Map<string, Element>();
  const handles = new Map<string, Element>();
  const animations: Animation[] = [];
  let cancel: (() => void) | undefined;
  let settle: (() => void) | undefined;
  let clearClick: (() => void) | undefined;
  let dragging = false;

  function track(map: Map<string, Element>) {
    return (key: string, ref: View | null) => {
      const node = element(ref);
      if (node) map.set(key, node);
      else map.delete(key);
    };
  }

  function stopAnimations() {
    for (const animation of animations.splice(0)) animation.cancel();
  }

  function attach(
    list: Element, order: readonly string[], commit: (change: ProjectMove) => void,
    selected: string, border: string, dark: boolean, scope: "workspace" | "project",
  ) {
    const win = list.ownerDocument.defaultView;
    if (!win || order.length < 2) return;
    // Install a non-passive listener before touchstart for WebKit (3083).
    // Touch events stay targeted at the original handle even outside the list.
    let touchMove: Listener | undefined;
    const onTouchMove: Listener = event => touchMove?.(event);

    const begin: Listener = down => {
      if (cancel || settle) return;
      const pointer = down.type === "pointerdown";
      const touch = down.type === "touchstart";
      const keyboard = down.type === "keydown";
      if (keyboard) {
        // Keep Enter for the row's normal Pressable action.
        if (down.repeat || down.key !== " ") return;
      } else if (touch) {
        if (down.touches?.length !== 1) return;
      } else if (down.button !== 0 || (pointer && (down.pointerType === "touch" || down.isPrimary === false))) {
        return;
      }
      // The host can publish a project ref before its snapshot is available.
      // Treat any not-yet-mounted section as another fixed slot.
      const keys = order.filter(key => sections.has(key) && handles.has(key));
      if (keys.length < 2) return;
      const from = keys.findIndex(key => handles.get(key)?.contains(down.target));
      if (from < 0) return;
      const handle = handles.get(keys[from])!;
      if (keyboard && down.target !== handle) return;
      // Ignore drags starting on interactive elements nested inside a handle (e.g. PR links).
      type DomNode = {
        tagName?: string;
        parentElement?: DomNode | null;
        getAttribute?(name: string): string | null;
      };
      for (let cur = down.target as DomNode | null; cur && cur !== (handle as unknown); cur = cur.parentElement ?? null) {
        const tag = cur.tagName?.toUpperCase();
        const role = cur.getAttribute?.("role")?.toLowerCase();
        if (tag === "A" || tag === "BUTTON" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" ||
            role === "link" || role === "button" || role === "textbox" || role === "checkbox") {
          return;
        }
      }
      const nodes = keys.map(key => sections.get(key)!);
      clearClick?.();
      stopAnimations();
      const boxes = nodes.map(node => node.getBoundingClientRect());
      if (boxes.some(box => !box.height)) return;
      const heights = nodes.map(node => node.offsetHeight);
      const centers = boxes.map(box => box.top + box.height / 2);
      const source = nodes[from];
      const doc = source.ownerDocument;
      const scroller = scrollParent(source, win);
      const startScroll = scroller?.scrollTop ?? 0;
      // Translated children extend scrollHeight. Bound edge scrolling by the
      // original content so dragging below the last row cannot grow it forever.
      let minScroll = 0;
      let maxScroll = scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
      const first = boxes[0], last = boxes[boxes.length - 1];
      if (scope === "workspace" && scroller) {
        const bounds = scroller.getBoundingClientRect();
        minScroll = Math.max(minScroll, startScroll + Math.min(0, first.top - bounds.top));
        maxScroll = Math.min(maxScroll, startScroll + Math.max(0, last.bottom - bounds.bottom));
      }
      const reduced = win.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const id = down.pointerId;
      const matches = (event: Pointer) => !pointer || event.pointerId === id;
      const initial = touch ? down.touches![0] : keyboard ? { clientX: 0, clientY: centers[from] } : down;
      let hold: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      let target = from;
      let frame: number | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      let observer: ResizeObserverLike | undefined;
      let y = initial.clientY;
      let restoreHandle: (() => void) | undefined;
      let lastFrame: number | undefined;

      const paint = (now?: number) => {
        if (now !== undefined && scroller && maxScroll > 0) {
          // 3083 uses a 20% edge region and 10px per 5ms at the edge.
          const { top, bottom } = scroller.getBoundingClientRect();
          const edge = Math.max(1, scroller.clientHeight / 5);
          const elapsed = lastFrame == null ? 16 : Math.min(32, now - lastFrame);
          lastFrame = now;
          const depth = y > initial.clientY ? Math.max(0, y - bottom + edge)
            : y < initial.clientY ? Math.min(0, y - top - edge) : 0;
          const speed = Math.max(-1, Math.min(1, depth / edge)) * elapsed * 2;
          const previous = scroller.scrollTop;
          scroller.scrollTop = Math.min(maxScroll, Math.max(minScroll, previous + speed));
          if (previous !== scroller.scrollTop) schedule();
        }
        const delta = y - initial.clientY + (scroller?.scrollTop ?? 0) - startScroll;
        // Keep the preview inside this section. Hit testing still follows
        // the pointer so a tall row can reach a much shorter end row.
        const preview = scope === "workspace"
          ? Math.max(first.top - boxes[from].top, Math.min(delta, last.bottom - boxes[from].bottom))
          : delta;
        source.style.transform = translate(preview) + (reduced ? "" : " scale(1.02)");
        const center = centers[from] + delta;
        let next = from;
        for (let i = 0; i < centers.length; i++) {
          if (Math.abs(center - centers[i]) < Math.abs(center - centers[next])) next = i;
        }
        if (next === target) return;
        target = next;
        // verticalListSortingStrategy (3082) includes the adjacent gap.
        const gap = (j: number) => boxes[j].top - boxes[j - 1].bottom;
        nodes.forEach((node, i) => {
          if (i === from) return;
          const shift = i > from && i <= target ? -boxes[from].height - gap(i)
            : i < from && i >= target ? boxes[from].height + gap(i + 1) : 0;
          node.style.transform = translate(shift);
        });
      };
      const schedule = () => {
        if (frame !== undefined) return;
        frame = win.requestAnimationFrame(now => {
          frame = undefined;
          paint(now);
        });
      };

      let releaseClick: ((waitForPointerUp?: boolean) => void) | undefined;
      const activate = () => {
        dragging = true;
        previews.get(win)?.();
        if (pointer) {
          handle.addEventListener("lostpointercapture", onCancel, false);
          try { handle.setPointerCapture(id); } catch { /* Window capture remains active. */ }
        }
        if (win.ResizeObserver) {
          observer = new win.ResizeObserver(() => {
            // The initial delivery can run after the first scaled frame. A
            // transformed bounding rect made every project taller than 50px
            // cancel its own drag. offsetHeight measures the layout box.
            if (nodes.some((node, i) => node.offsetHeight !== heights[i])) finish(false, true);
          });
          for (const node of nodes) observer.observe(node);
        }
        // Only the compatibility click generated by this pointer on this
        // handle belongs to the drag. Never suppress keyboard activation.
        const onClick: Listener = event => {
          if (keyboard || event.detail === 0 || event.button !== 0 || !handle.contains(event.target)) return;
          if (pointer && event.pointerId != null && !matches(event)) return;
          if (touch && event.pointerType && event.pointerType !== "touch") return;
          stopClick(event);
          clearClick?.();
        };
        handle.addEventListener("click", onClick, true);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let waitUp: Listener | undefined;
        clearClick = () => {
          clearTimeout(timer);
          if (waitUp) {
            win.removeEventListener(pointer ? "pointerup" : "mouseup", waitUp, true);
            win.removeEventListener("pointercancel", waitUp, true);
            waitUp = undefined;
          }
          handle.removeEventListener("click", onClick, { capture: true });
          clearClick = undefined;
        };
        releaseClick = (waitForPointerUp = false) => {
          if (waitForPointerUp && !keyboard && !touch) {
            // Cancelled while button is still held (e.g. Escape / ResizeObserver):
            // keep click suppression until the matching pointerup + synthetic click finishes.
            waitUp = ev => {
              if (!matches(ev)) return;
              if (waitUp) {
                win.removeEventListener(pointer ? "pointerup" : "mouseup", waitUp, true);
                win.removeEventListener("pointercancel", waitUp, true);
                waitUp = undefined;
              }
              clearTimeout(timer);
              timer = setTimeout(() => clearClick?.(), 0);
            };
            win.addEventListener(pointer ? "pointerup" : "mouseup", waitUp, true);
            win.addEventListener("pointercancel", waitUp, true);
            timer = setTimeout(() => clearClick?.(), 2500);
          } else {
            timer = setTimeout(() => clearClick?.(), 0);
          }
        };
        for (const node of nodes) {
          node.style.transition = reduced || (node === source && !keyboard) ? "none" : "transform 200ms ease";
        }

        // 3081 moves the wrapper. 3827/3863 decorate only its active row or
        // header. Use an inset border so the decoration cannot change layout.
        const { cursor, boxShadow, zIndex, transform } = handle.style;
        const shadow = dark ? "0 4px 8px rgba(0,0,0,.2)" : "0 4px 16px rgba(0,0,0,.04)";
        restoreHandle = () => Object.assign(handle.style, { cursor, boxShadow, zIndex, transform });
        // Leave backgroundColor to Pressable, which changes it on press/release.
        Object.assign(handle.style, {
          cursor: "grabbing", zIndex: "3",
          boxShadow: "inset 0 0 0 1px " + border + ", inset 0 0 0 100px " + selected + ", " + shadow,
          transform: reduced ? "" : "scale(1.02)",
        });
        Object.assign(source.style, { zIndex: "1000", opacity: "0.9" });
      };
      const onMove: Listener = event => {
        if (!matches(event)) return;
        if (!touch && event.buttons === 0) return finish(false);
        if (touch && event.touches?.length !== 1) return finish(false);
        const point = touch ? event.touches![0] : event;
        y = point.clientY;
        if (!dragging) {
          const distance = Math.hypot(point.clientX - initial.clientX, y - initial.clientY);
          // Leave normal scrolling untouched until the hold timer fires.
          if (touch) {
            if (distance > 8) finish(false);
            return;
          }
          if (distance <= 6) return;
          activate();
        }
        event.preventDefault();
        schedule();
      };
      const preventNativeDrag: Listener = event => {
        if (handle.contains(event.target)) event.preventDefault();
      };
      const onUp: Listener = event => {
        if (!matches(event)) return;
        if (dragging) {
          if (touch) event.preventDefault(); // No compatibility click after a stationary hold.
          else y = event.clientY;
          paint();
        }
        finish(true);
      };
      const onCancel: Listener = event => { if (matches(event)) finish(false); };
      const onKeyDown: Listener = event => {
        if (event.key === "Escape") {
          if (dragging && handle.contains(event.target)) stopClick(event);
          return finish(false, true);
        }
        if (!keyboard || event.target !== handle) return;
        if (event.key === " " || event.key === "Enter" || event.key === "Tab") {
          stopClick(event);
          if (!event.repeat) finish(true);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          stopClick(event);
          const next = target + (event.key === "ArrowDown" ? 1 : -1);
          if (next < 0 || next >= nodes.length) return;
          if (scroller) {
            const bounds = scroller.getBoundingClientRect();
            const rect = boxes[next];
            const offset = scroller.scrollTop - startScroll;
            if (rect.bottom - offset > bounds.bottom) scroller.scrollTop = startScroll + rect.bottom - bounds.bottom;
            else if (rect.top - offset < bounds.top) scroller.scrollTop = startScroll + rect.top - bounds.top;
          }
          y = centers[next] + startScroll - (scroller?.scrollTop ?? 0);
          paint();
        } else finish(false);
      };
      const onVisibility: Listener = () => { if (doc.hidden) finish(false); };
      // Capture also receives blur from the previously focused Pressable.
      const onBlur: Listener = event => { if (event.target === win) finish(false); };
      const onScroll = () => {
        if (touch && !dragging) finish(false);
        else if (dragging && !keyboard) schedule();
      };
      const listeners: [string, Listener][] = [
        ["blur", onBlur], ["keydown", onKeyDown], ["resize", () => finish(false)],
        ["dragstart", preventNativeDrag], ["selectstart", preventNativeDrag],
      ];
      if (touch) listeners.push(["touchstart", onCancel], ["touchend", onUp], ["touchcancel", onCancel],
        ["contextmenu", event => {
          if (handle.contains(event.target) && (!event.pointerType || event.pointerType === "touch")) stopClick(event);
        }]);
      else if (pointer) listeners.push(["pointermove", onMove], ["pointerup", onUp], ["pointercancel", onCancel]);
      else if (keyboard) listeners.push(["pointerdown", () => finish(false)]);
      else listeners.push(["mousemove", onMove], ["mouseup", onUp]);
      const finish = (drop: boolean, stillHeld = false) => {
        if (finished) return;
        finished = true;
        cancel = undefined;
        clearTimeout(hold);
        touchMove = undefined;
        observer?.disconnect();
        observer = undefined;
        handle.removeEventListener("lostpointercapture", onCancel, false);
        doc.removeEventListener("visibilitychange", onVisibility, false);
        for (const [name, handler] of listeners) win.removeEventListener(name, handler, true);
        scroller?.removeEventListener("scroll", onScroll, true);
        if (frame !== undefined) win.cancelAnimationFrame(frame);
        if (!dragging) return;
        dragging = false;
        if (pointer && handle.hasPointerCapture?.(id)) {
          try { handle.releasePointerCapture(id); } catch { /* already released */ }
        }
        releaseClick?.(stillHeld);
        const before = nodes.map(center);
        // Retain the preview through React's commit. Invert the remaining
        // displacement before paint, including any partially finished shift.
        settle = () => {
          clearTimeout(settleTimer);
          settleTimer = undefined;
          settle = undefined;
          restoreHandle?.();
          for (const node of nodes) {
            node.style.transition = "none";
            node.style.transform = "";
          }
          Object.assign(source.style, { zIndex: "", opacity: "" });
          const after = nodes.map(center);
          nodes.forEach((node, i) => {
            node.style.transition = "";
            const dy = before[i] - after[i];
            if (reduced || !node.animate || Math.abs(dy) < 0.5) return;
            animations.push(node.animate(
              [{ transform: translate(dy) }, { transform: translate(0) }],
              { duration: 200, easing: "ease" },
            ));
          });
        };
        if (drop && target !== from) {
          settleTimer = setTimeout(() => settle?.(), 100);
          try {
            commit({ visible: keys, key: keys[from], anchor: keys[target], after: target > from });
          } catch (error) {
            settle?.();
            throw error;
          }
        } else settle();
      };
      cancel = () => finish(false);
      for (const [name, handler] of listeners) {
        win.addEventListener(name, handler, true);
      }
      doc.addEventListener("visibilitychange", onVisibility, false);
      scroller?.addEventListener("scroll", onScroll, true);
      if (touch) {
        touchMove = onMove;
        // Match 3081/3088: pick up even when the finger stays still.
        hold = setTimeout(() => { activate(); paint(); }, 180);
      } else if (keyboard) {
        stopClick(down);
        activate();
        paint();
      }
    };
    const cursors = new Map<Element, string>();
    for (const key of order) {
      const handle = handles.get(key);
      if (handle) {
        cursors.set(handle, handle.style.cursor);
        handle.style.cursor = "grab";
      }
    }
    // Some runtimes expose PointerEvent but dispatch compatibility mouse
    // events. The active session ignores duplicates.
    const starts = ["pointerdown", "mousedown", "touchstart", "keydown"];
    for (const name of starts) list.addEventListener(name, begin, true);
    list.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    return () => {
      for (const name of starts) list.removeEventListener(name, begin, true);
      list.removeEventListener("touchmove", onTouchMove, true);
      cancel?.();
      for (const [handle, cursor] of cursors) handle.style.cursor = cursor;
    };
  }
  return {
    root, section: track(sections), handle: track(handles), attach,
    dragging: () => dragging,
    settle: () => settle?.(),
    dispose: () => { cancel?.(); settle?.(); clearClick?.(); stopAnimations(); },
  };
}

export function useProjectDrag(
  keys: readonly string[],
  enabled: boolean,
  move: (change: ProjectMove) => void,
  selected: string,
  border = "transparent",
  dark = false,
  scope: "workspace" | "project" = "project",
) {
  const drag = useMemo(createDrag, []);
  const latest = useRef(move);
  // A settings acknowledgement can give the same order a fresh array identity.
  // Only cancel an in-progress drag if the actual set or order changes.
  const signature = JSON.stringify([keys, selected, border, dark, scope]);
  const binding = useRef<{ list: Element; signature: string; detach?: () => void } | null>(null);
  useLayoutEffect(() => {
    latest.current = move;
    drag.settle();
    const list = enabled ? element(drag.root.current) : null;
    if (list && binding.current?.list === list && binding.current.signature === signature) return;
    binding.current?.detach?.();
    binding.current = list ? {
      list, signature, detach: drag.attach(list, keys, change => latest.current(change), selected, border, dark, scope),
    } : null;
  });
  useLayoutEffect(() => () => {
    binding.current?.detach?.();
    binding.current = null;
    drag.dispose();
  }, [drag]);
  return drag;
}

const previews = new WeakMap<Browser, () => void>();

// A non-modal hover card must not steal focus or block clicks like RN Modal.
// Native popovers paint above the desktop panel's transform and clipping.
export function showHoverCard(anchor: View | null, ref: View | null, dismiss: () => void) {
  const row = element(anchor);
  const card = element(ref);
  if (!row || !card?.showPopover) return dismiss();
  const win = card.ownerDocument.defaultView;
  const rect = row.getBoundingClientRect();
  if (rect.right + 276 > win.innerWidth) return dismiss();
  previews.get(win)?.();
  previews.set(win, dismiss);
  card.setAttribute("popover", "manual");
  try { card.showPopover(); } catch { return dismiss(); }
  const top = Math.max(8, Math.min(rect.top, win.innerHeight - card.getBoundingClientRect().height - 8));
  Object.assign(card.style, {
    position: "fixed", margin: "0", left: rect.right + 8 + "px", top: top + "px",
    right: "auto", bottom: "auto", opacity: "1",
    transition: win.matchMedia("(prefers-reduced-motion: reduce)").matches ? "" : "opacity 80ms ease",
  });
  win.addEventListener("scroll", dismiss, true);
  win.addEventListener("resize", dismiss, true);
  return () => {
    win.removeEventListener("scroll", dismiss, true);
    win.removeEventListener("resize", dismiss, true);
    if (previews.get(win) === dismiss) previews.delete(win);
    try { card.hidePopover?.(); } catch { /* already hidden */ }
  };
}

export function scrim(ref: View | null, color: string) {
  const node = element(ref);
  if (node) node.style.backgroundImage = "linear-gradient(to right, transparent, " + color + " 26.4px)";
}

// ProjectIcon (2288) fixes its fallback at >=9px/600 and exposes no textStyle.
// Only the RN Web Text (265) in this icon slot needs the 3787/3783 override.
export function projectIconInitial(ref: View | null, fontFamily: string | undefined, size: 8 | 9) {
  const slot = element(ref) as (Element & {
    querySelector?(selector: string): { style: Record<string, string> } | null;
  }) | null;
  const text = slot?.querySelector?.('[dir="auto"]');
  if (text && fontFamily) Object.assign(text.style, { fontFamily, fontSize: size + "px", fontWeight: "normal" });
}
