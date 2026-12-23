import { useState, useSyncExternalStore } from "react";

type Progress = { succeeded: string[]; details: string[]; uncertain?: string };
type Decision = { done: boolean; detail?: string; unknown?: boolean };
const pending = Symbol();
const batches = new Map<string, string | typeof pending>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(key: string, state?: string | typeof pending) {
  if (state) batches.set(key, state);
  else batches.delete(key);
  listeners.forEach(listener => listener());
}

export function takeBatchNotice(key: string) {
  const state = batches.get(key);
  return state === pending ? "正在等待已提交项的回执，请勿重复操作。" : state ?? "";
}

// A page can remount before the previous submission returns. A one-time
// read on mount would miss its eventual confirmation or unknown result.
export function useBatchNotice(key: string) {
  const state = useSyncExternalStore(subscribe, () => batches.get(key));
  const [local, setLocal] = useState("");
  function update(message: string) {
    if (typeof batches.get(key) === "string") publish(key);
    setLocal(message);
  }
  return [state ? takeBatchNotice(key) : local, update, state === pending] as const;
}

// A host change or unmount can only prevent future submissions. Preserve a
// non-sensitive count for the next visit, including the last in-flight result.
export async function submitSerial<T extends { title: string }>(
  key: string, rows: readonly T[], live: () => boolean, identify: (row: T) => string,
  submit: (row: T, index: number) => Promise<Decision>,
): Promise<Progress> {
  const progress: Progress = { succeeded: [], details: [] };
  if (batches.get(key) === pending) {
    progress.details.push(takeBatchNotice(key), `尚未提交 ${rows.length} 条。`);
    return progress;
  }
  publish(key, pending);
  let sent = 0;
  try {
    for (const row of rows) {
      if (!live()) break;
      let result: Decision;
      try {
        result = await submit(row, sent++);
      } catch (error) {
        result = { done: false, unknown: true, detail: error instanceof Error ? error.message : String(error) };
      }
      if (result.unknown) {
        progress.uncertain = identify(row);
        progress.details.push(`「${row.title}」结果未知，已停止，请刷新核对。${result.detail ?? ""}`);
        break;
      }
      if (result.done) progress.succeeded.push(identify(row));
      if (result.detail) progress.details.push(`「${row.title}」${result.detail}`);
    }
    if (sent < rows.length || progress.uncertain) progress.details.push(`尚未提交 ${rows.length - sent} 条。`);
    return progress;
  } finally {
    publish(key, live() ? undefined :
      `上次操作已停止，确认成功 ${progress.succeeded.length} 条。尚未提交 ${rows.length - sent} 条。` +
      (progress.uncertain ? "有结果未知的操作，请先刷新核对。" : ""));
  }
}
