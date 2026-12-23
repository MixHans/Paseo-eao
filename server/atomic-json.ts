import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";

const queues = new Map<string, Promise<void>>();

// Hold the queue through read, mutation and rename, including error cleanup.
export async function serialFile<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
  const result = (queues.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => {}, () => {});
  queues.set(key, tail);
  try {
    return await result;
  } finally {
    if (queues.get(key) === tail) queues.delete(key);
  }
}

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function replaceJson(file: string, data: unknown, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("插件已停用。");
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      if (signal?.aborted) throw new Error("插件已停用。");
      await handle.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (signal?.aborted) throw new Error("插件已停用。");
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}
