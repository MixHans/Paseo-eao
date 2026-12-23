import type { PaseoAgent } from "@getpaseo/client";
import { join } from "node:path";
import { z } from "zod";
import { readJson, replaceJson, serialFile } from "./atomic-json";
import { paseoHome } from "./host-client";

const MAX_TOMBSTONES = 5000;
const tombstones = () => join(paseoHome(), "archive-cleaner-deleted-handles.json");
const pending = () => join(paseoHome(), "archive-cleaner-pending-deletes.json");
const keySchema = z.string().refine(value => {
  try {
    const pair = JSON.parse(value);
    return Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === "string" && s.trim());
  } catch { return false; }
});
const records = z.array(keySchema);
const journal = z.array(z.object({
  hostId: z.string().min(1), id: z.string().min(1), archivedAt: z.iso.datetime({ offset: true }),
  keys: records,
}));
export type PendingDelete = z.infer<typeof journal>[number];

export function makeHandleKey(providerId: string, handle: string): string {
  return JSON.stringify([providerId, handle]);
}

export function agentHandleKeys({ provider, persistence }: Pick<PaseoAgent, "provider" | "persistence">) {
  const handles = [persistence?.sessionId, persistence?.nativeHandle];
  return [...new Set(handles.filter((h): h is string => typeof h === "string" && !!h.trim())
    .map(h => makeHandleKey(provider, h)))];
}

async function load<T>(file: string, parse: (data: unknown) => T[]) {
  try {
    const input = await readJson(file);
    return input === undefined ? [] : parse(input);
  } catch {
    throw new Error("删除记录损坏或不可读，请先检查记录文件。");
  }
}

export function loadPendingDeletes() {
  const file = pending();
  return serialFile(file, () => load(file, data => journal.parse(data)));
}

export async function loadDeletedHandles() {
  // Read the journal first. A confirmed deletion always reaches the permanent
  // records before its pending entry disappears.
  const unresolved = await loadPendingDeletes();
  const file = tombstones();
  const stored = await serialFile(file, () => load(file, data => records.parse(data)));
  return new Set([...stored, ...unresolved.flatMap(row => row.keys)]);
}

export async function recordDeletedHandles(keys: string[], signal?: AbortSignal) {
  if (!keys.length) return;
  const file = tombstones();
  await serialFile(file, async () => {
    const stored = new Set(await load(file, data => records.parse(data)));
    for (const key of records.parse(keys)) {
      stored.delete(key);
      stored.add(key);
    }
    await replaceJson(file, [...stored].slice(-MAX_TOMBSTONES), signal);
  });
}

export function sameTarget(a: Omit<PendingDelete, "keys">, b: Omit<PendingDelete, "keys">) {
  return a.hostId === b.hostId && a.id === b.id && a.archivedAt === b.archivedAt;
}

export function markPending(row: PendingDelete, reserve: boolean, signal: AbortSignal) {
  const file = pending();
  return serialFile(file, async () => {
    const existing = await load(file, data => journal.parse(data));
    const next = existing.filter(previous => !sameTarget(previous, row));
    if (reserve) next.push(row);
    await replaceJson(file, journal.parse(next), signal);
  });
}

// Import and deletion must also exclude one another across both provider handles.
const writing = new Set<string>();
export function claimHandles(keys: string[]) {
  if (keys.some(key => writing.has(key))) return;
  for (const key of keys) writing.add(key);
  return () => { for (const key of keys) writing.delete(key); };
}
