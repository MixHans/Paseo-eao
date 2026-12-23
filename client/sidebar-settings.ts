import { useSettings, useWorkspaces, type WorkspaceRef } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { sidebarDeviceSettings, sidebarHostSettings, type SidebarDevice } from "../shared/sidebar";
import {
  moveProjects, removeReleasedPins, reorderWorkspaces, type ProjectMove, type WorkspaceOrder,
} from "./sidebar-model";

type DocumentState<T> = (
  | { status: "ready"; values: T; revision: string }
  | { status: "error" | "invalid" | "loading" }
) & {
  saving: boolean;
  save(values: T, revision: string): Promise<boolean>;
  reload(): Promise<void>;
};
// SDK hooks can return a new wrapper even when their underlying methods
// refer to the same document. Keep event callbacks stable between commits.
export function useLatestAction<Args extends unknown[], R>(action: (...args: Args) => R) {
  const current = useRef(action);
  useLayoutEffect(() => { current.current = action; });
  return useCallback((...args: Args) => current.current(...args), []);
}

type Edit<T> = (current: T) => T;

// Keep edits, not a stale replacement document. In-flight edits remain in the
// optimistic projection until useSettings publishes the acknowledged revision.
function useEdits<T>(state: DocumentState<T>, defaults: T, label: string) {
  const toast = useToast();
  const [queue, setQueue] = useState<Edit<T>[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const [ack, setAck] = useState<{ revision: string; count: number } | null>(null);
  const ready = state.status === "ready";
  const saved = ready ? state.values : defaults;
  const applied = ready && ack && ack.revision !== state.revision ? ack.count : 0;
  const values = useMemo(
    () => queue.slice(applied).reduce((value, edit) => edit(value), saved),
    [queue, applied, saved],
  );

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!queue.length || inFlight.current || state.saving || state.status === "loading") return;
    if (state.status !== "ready") {
      setQueue([]);
      setAck(null);
      setAttempt(0);
      setFailedCount(0);
      toast.show("保存" + label + "失败，已撤销未保存的更改", { variant: "warning" });
      return;
    }
    if (attempt >= 3) {
      const drop = failedCount > 0 ? Math.min(failedCount, queue.length) : queue.length;
      setQueue(prev => prev.slice(drop));
      setAck(null);
      setAttempt(0);
      setFailedCount(0);
      toast.show("保存" + label + "失败，已撤销该批未保存的更改", { variant: "warning" });
      return;
    }
    if (ack) {
      if (applied) {
        setQueue(prev => prev.slice(applied));
        setAck(null);
      }
      return;
    }
    const batchCount = failedCount > 0 ? Math.min(failedCount, queue.length) : queue.length;
    const batchValues = batchCount === queue.length
      ? values
      : queue.slice(0, batchCount).reduce((value, edit) => edit(value), saved);
    if (JSON.stringify(batchValues) === JSON.stringify(saved)) {
      setQueue(prev => prev.slice(batchCount));
      setAttempt(0);
      setFailedCount(0);
      return;
    }
    const revision = state.revision;
    inFlight.current = true;
    void (async () => {
      let ok = false;
      try {
        ok = await state.save(batchValues, revision);
        if (!ok && mounted.current) await state.reload();
      } catch (error) {
        console.warn("保存或重新读取" + label + "失败", error);
      } finally {
        inFlight.current = false;
        if (mounted.current) {
          if (ok) {
            setAttempt(0);
            setFailedCount(0);
            setAck({ revision, count: batchCount });
          } else {
            setFailedCount(batchCount);
            setAttempt(n => n + 1);
          }
        }
      }
    })();
  }, [ack, applied, attempt, failedCount, label, queue, saved, state, toast, values]);

  const reload = useLatestAction(() => state.reload().catch(error => {
    if (mounted.current) toast.show("重新读取" + label + "失败，" + String(error), { variant: "warning" });
  }));
  // Bounded recovery if ack'd revision reverts or matches before React observes the change.
  useEffect(() => {
    if (!ack || applied) return;
    const timer = setTimeout(() => {
      if (!mounted.current) return;
      setQueue(prev => prev.slice(ack.count));
      setAck(null);
      void reload();
    }, 3000);
    return () => clearTimeout(timer);
  }, [ack, applied, reload]);

  const edit = useCallback((change: Edit<T>) => {
    setQueue(prev => [...prev, change]);
  }, []);
  return { ready, values, edit };
}

const DEVICE_DEFAULTS = sidebarDeviceSettings.schema.parse({});
const HOST_DEFAULTS = sidebarHostSettings.schema.parse({});

export function useSidebarSettings(online: readonly string[]) {
  const toast = useToast();
  const device = useSettings(sidebarDeviceSettings);
  const host = useSettings(sidebarHostSettings);
  const prefs = useEdits(device, DEVICE_DEFAULTS, "本机侧边栏设置");
  const order = useEdits(host, HOST_DEFAULTS, "侧边栏顺序");

  const move = useCallback((change: ProjectMove) => {
    order.edit(prev => ({ ...prev, projectOrder: moveProjects(prev.projectOrder, online, change) }));
  }, [order.edit, online]);

  const moveWorkspace = useCallback((
    field: WorkspaceOrder, project: string, rows: readonly WorkspaceRef[], change: ProjectMove,
  ) => {
    order.edit(prev => reorderWorkspaces(prev, field, project, rows, change));
  }, [order.edit]);

  const releasePin = useCallback((key: string) => {
    order.edit(prev => removeReleasedPins(prev, new Set([key])));
  }, [order.edit]);

  // Only an explicit unpin retires a saved slot. Filtering and disconnecting
  // also hide rows. Read the acknowledged values so an optimistic rollback
  // cannot requeue a failed cleanup indefinitely.
  const savedPins = host.status === "ready" ? host.values.pinnedOrderByProject : HOST_DEFAULTS.pinnedOrderByProject;
  const savedPinKeys = useMemo(() => new Set(Object.values(savedPins).flat()), [savedPins]);
  const released = useWorkspaces({ where: w => w.pinnedAt === null && savedPinKeys.has(w.ref.key) });
  const previousRelease = useRef("");
  useEffect(() => {
    if (!order.ready) return;
    const keys = released.map(w => w.key);
    const signature = JSON.stringify(keys);
    if (signature === previousRelease.current) return;
    previousRelease.current = signature;
    if (!keys.length) return;
    const removed = new Set(keys);
    order.edit(prev => removeReleasedPins(prev, removed));
  }, [order.ready, order.edit, released]);

  const set = useCallback((patch: Partial<SidebarDevice>) => {
    prefs.edit(prev => ({ ...prev, ...patch }));
  }, [prefs.edit]);

  const toggleRowItem = useCallback((key: keyof SidebarDevice["rowItems"]) => {
    const enabled = !prefs.values.rowItems[key];
    prefs.edit(prev => ({
      ...prev,
      rowItems: { ...prev.rowItems, [key]: enabled },
    }));
  }, [prefs.edit, prefs.values.rowItems]);

  const toggle = useCallback((field: "collapsedProjectKeys" | "collapsedSections" | "selectedProjectKeys" | "selectedHostIds", key: string) => {
    const enabled = !prefs.values[field].includes(key);
    prefs.edit(prev => {
      const next = new Set(prev[field]);
      if (enabled) next.add(key);
      else next.delete(key);
      return { ...prev, [field]: [...next] };
    });
  }, [prefs.edit, prefs.values]);

  const mark = useCallback((
    key: string, stamp: string, action: "read" | "unread" | "clear", stale: readonly { key: string }[],
  ) => {
    prefs.edit(prev => {
      const read = { ...prev.read };
      const unread = { ...prev.unread };
      for (const ref of stale) {
        delete read[ref.key];
        delete unread[ref.key];
      }
      delete read[key];
      delete unread[key];
      if (action === "unread") unread[key] = stamp;
      if (action === "read") read[key] = stamp;
      return { ...prev, read, unread };
    });
  }, [prefs.edit]);

  const failed = [host, device].some(s => s.status === "invalid" || s.status === "error");
  const retry = useLatestAction(() => {
    void Promise.all([host.reload(), device.reload()]).catch(error =>
      toast.show("重新读取侧边栏设置失败，" + String(error), { variant: "warning" }));
  });
  return useMemo(() => ({
    ...prefs.values, ...order.values, move, moveWorkspace, releasePin, toggle, set, toggleRowItem, mark,
    hostReady: order.ready, deviceReady: prefs.ready, failed, retry,
  }), [prefs.values, order.values, move, moveWorkspace, releasePin, toggle, set, toggleRowItem, mark,
    order.ready, prefs.ready, failed, retry]);
}

export type SidebarSettings = ReturnType<typeof useSidebarSettings>;
