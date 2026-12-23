import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CliLoginSession, CliTarget, CliUpdateJob } from "../shared/cli";
import { useLive } from "./use-live";

type Task = CliLoginSession | CliUpdateJob;
type Kind = "login" | "update";
const taskId = (task: Task) => "sessionId" in task ? task.sessionId : task.jobId;
const isActive = (task: Task) => task.status === "pending" || task.status === "running";

// Keep only identifiers between tabs. Never put OAuth URLs or codes in the task registry.
const ids = new Map<string, string>();
const starts = new Map<string, symbol>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(key: string, id?: string) {
  if (id) ids.set(key, id);
  else ids.delete(key);
  listeners.forEach(listener => listener());
}

export function useCliTask<T extends Task>(
  hostId: string, kind: Kind, target: CliTarget,
  poll: (id: string) => Promise<T>, finished: (task: T) => void,
) {
  const key = JSON.stringify([hostId, kind, target]);
  const id = useSyncExternalStore(subscribe, () => ids.get(key));
  const live = useLive();
  const [result, setResult] = useState<T>();
  const [error, setError] = useState("");
  const handlers = useRef({ poll, finished });
  useLayoutEffect(() => { handlers.current = { poll, finished }; });
  const wake = useRef<() => void>(() => {});

  async function start(request: () => Promise<T>) {
    if (!live.current) return;
    const token = Symbol();
    if (starts.has(key)) throw new Error("任务正在启动");
    starts.set(key, token);
    try {
      const task = await request();
      if (task.target !== target) throw new Error("任务来源不匹配");
      if (starts.get(key) !== token) return;
      if (live.current) {
        setError("");
        setResult(task);
        if (!isActive(task)) handlers.current.finished(task);
      }
      publish(key, isActive(task) ? taskId(task) : undefined);
      return live.current ? task : undefined;
    } finally {
      if (starts.get(key) === token) starts.delete(key);
    }
  }

  useLayoutEffect(() => {
    if (!id) return;
    setError("");
    let stopped = false, polling = false, rerun = false, failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => !stopped && ids.get(key) === id;
    const tick = async () => {
      if (!current()) return;
      if (polling) { rerun = true; return; }
      clearTimeout(timer);
      polling = true;
      try {
        const next = await handlers.current.poll(id);
        if (!current()) return;
        if (taskId(next) !== id || next.target !== target) throw new Error("任务身份不匹配");
        failures = 0;
        setError("");
        setResult(next);
        if (!isActive(next)) {
          publish(key);
          handlers.current.finished(next);
          return;
        }
      } catch (err) {
        if (!current()) return;
        const message = err instanceof Error ? err.message : String(err);
        const expired = message.includes("不存在或已过期");
        if (expired || ++failures >= (kind === "login" ? 5 : 3)) {
          setError(expired ? message : "连接中断，任务状态未知，请恢复查询。");
          if (expired) {
            setResult(undefined);
            publish(key);
          }
          return;
        }
      } finally {
        polling = false;
      }
      if (!current()) return;
      timer = setTimeout(tick, rerun ? 0 : 1500);
      rerun = false;
    };
    wake.current = () => { failures = 0; void tick(); };
    void tick();
    return () => {
      stopped = true;
      wake.current = () => {};
      clearTimeout(timer);
    };
  }, [key, id, target, kind]);

  const retry = useCallback(() => wake.current(), []);
  const task = result && (id ? taskId(result) === id : !isActive(result)) ? result : undefined;
  return { task, id, error, start, retry, current: (value: string) => live.current && ids.get(key) === value };
}
