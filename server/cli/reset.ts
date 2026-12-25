import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomBytes } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { withHostClient } from "../host-client";
import { assertActive, type Lifecycle } from "../lifecycle";
import { absolutePath, codexHome, loadProviderConfig, paseoHome, providerCommand, runCommand } from "./runtime";

function isDynamicCodexArtifact(name: string) {
  return /(?:\.sqlite(?:-(?:wal|shm|journal))?|\.lock)$/i.test(name) ||
    /^(?:auth\.json|models_cache\.json|\.codex-global-state\.json|history\.jsonl|installation_id|tmp|\.tmp|cache|sessions|archived_sessions|thread-writer-locks)$/i.test(name);
}

function isLockableSqliteOrLock(name: string) {
  return /(?:\.sqlite(?:-(?:wal|shm|journal))?|\.lock)$/i.test(name);
}

function isFileBusyError(err: unknown) {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function contains(parent: string, child: string) {
  const rest = relative(parent, child);
  return !rest || (rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest));
}

async function sameDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory() || relative(path, await realpath(path))) {
    throw new Error("目录无效或包含链接，拒绝重置。");
  }
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

export async function verifyDirectory(raw: string) {
  const path = absolutePath(raw, "CODEX_HOME");
  const root = parse(path).root;
  if (root === path) throw new Error("不能重置卷根目录。");
  for (let current = dirname(path); current !== root; current = dirname(current)) await sameDirectory(current);
  return { path, identity: await sameDirectory(path) };
}

async function protectedRoots(context: PluginHandlerContext, hostId: string, signal: AbortSignal) {
  return withHostClient(context, async client => {
    assertActive(signal);
    const { projects } = await client.listProjects();
    const roots = new Set<string>();
    for (const p of projects) {
      if (p.projectRootPath != null && p.projectRootPath !== "") roots.add(p.projectRootPath);
    }
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      assertActive(signal);
      const page = await client.fetchWorkspaces({
        filter: { includeBackground: true, includeInternal: true }, page: { limit: 200, cursor },
      });
      for (const workspace of page.entries) {
        if (workspace.workspaceDirectory != null && workspace.workspaceDirectory !== "") {
          roots.add(workspace.workspaceDirectory);
        }
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
      if (typeof page.pageInfo.hasMore !== "boolean" || (page.pageInfo.hasMore && !cursor) ||
          (cursor && cursors.has(cursor))) throw new Error("工作区分页不完整，拒绝重置。");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if ([...roots].some(root => typeof root !== "string" || !isAbsolute(root))) {
      throw new Error("工作区路径不完整，拒绝重置。");
    }
    return [...roots];
  }, hostId, true);
}

async function checkProtected(path: string, roots: string[]) {
  const protectedTrees = [paseoHome(), dirname(process.execPath), process.env.SystemRoot,
    process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData,
    ...(process.platform === "win32" ? [] : ["/etc", "/usr", "/bin", "/sbin", "/System", "/var/lib"])];
  for (const root of [...protectedTrees, homedir(), tmpdir(), process.cwd(), ...roots]) {
    if (root === undefined) continue;
    if (!isAbsolute(root)) throw new Error("受保护目录信息不完整，拒绝重置。");
    let canonical = root;
    try { canonical = await realpath(root); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    for (const location of [root, canonical]) {
      if (contains(path, location) || (protectedTrees.includes(root) && contains(location, path))) {
        throw new Error("该目录可能涉及受保护数据、项目或工作区，拒绝重置。");
      }
    }
  }
}

async function checkDedicated(path: string) {
  const name = basename(path);
  const named = /^\.?codex$/i.test(name) || (/^home$/i.test(name) && /^\.?codex$/i.test(basename(dirname(path))));
  const entries = await readdir(path, { withFileTypes: true });
  const children = new Map<string, string>();
  let marker = false;
  let strongMarker = false;
  let config = false;
  for (const entry of entries) {
    const info = await lstat(join(path, entry.name), { bigint: true });
    if (entry.isSymbolicLink() || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
      throw new Error("Codex 目录包含链接或特殊文件，拒绝重置。");
    }
    children.set(entry.name, [info.dev, info.ino, info.birthtimeNs].join(":"));
    if (entry.isDirectory() && /^(?:sessions|archived_sessions|\.sandbox|thread-writer-locks)$/i.test(entry.name)) marker = true;
    if (!entry.isFile()) continue;
    if (/^config\.toml$/i.test(entry.name)) config = true;
    if (/^(?:(?:state|logs|goals|memories|queue|thread_history|turn_metadata)_\d+\.sqlite|\.codex-global-state\.json)$/i.test(entry.name)) strongMarker = true;
    if (/^(?:history\.jsonl|installation_id|models_cache\.json|\.sqlite-maintenance\.lock|auth\.json\.lock|auth\.lock)$/i.test(entry.name)) marker = true;
    if (/^auth\.json$/i.test(entry.name)) {
      const file = join(path, entry.name);
      if (!info.isFile() || info.nlink !== 1n || info.size > 1024n * 1024n) throw new Error("无法安全验证 Codex 凭据。");
      try {
        const auth = JSON.parse(await readFile(file, "utf8"));
        strongMarker ||= !!(auth?.tokens?.access_token || auth?.OPENAI_API_KEY || auth?.auth_mode === "chatgpt");
      } catch { throw new Error("Codex 凭据文件无法验证。"); }
    }
  }
  if (named ? !marker && !strongMarker && !config : !config || !strongMarker) {
    throw new Error("未能核实 Codex 专用目录归属，拒绝重置。");
  }
  return children;
}

export async function verifyCodexHome(raw: string, roots: string[]) {
  const verified = await verifyDirectory(raw);
  await checkProtected(verified.path, roots);
  const children = await checkDedicated(verified.path);
  if (await sameDirectory(verified.path) !== verified.identity) throw new Error("目录已变化。");
  return { ...verified, children };
}

interface ResetInput { hostId?: string; codexHome?: string; codexResetToken?: string }

export class CodexReset {
  private grant?: Awaited<ReturnType<typeof verifyCodexHome>> & { token: string; hostId: string; expires: number };

  async prepare(context: PluginHandlerContext, hostId: string | undefined, signal: AbortSignal) {
    if (!hostId) throw new Error("重置前必须明确当前主机。");
    const { env } = await loadProviderConfig("codex");
    assertActive(signal);
    const verified = await verifyCodexHome(codexHome(env), await protectedRoots(context, hostId, signal));
    assertActive(signal);
    const token = randomBytes(32).toString("base64url");
    this.grant = { ...verified, hostId, token, expires: Date.now() + 60_000 };
    return { hostId, codexHome: verified.path, codexResetToken: token };
  }

  consume(input: ResetInput) {
    const grant = this.grant;
    if (!grant || input.codexResetToken !== grant.token || input.hostId !== grant.hostId ||
        input.codexHome !== grant.path || grant.expires <= Date.now()) {
      throw new Error("重置确认无效或已过期，请重新预检。");
    }
    this.grant = undefined;
    return grant;
  }

  async perform(context: PluginHandlerContext, grant: ReturnType<CodexReset["consume"]>, life: Lifecycle) {
    const { path, identity, hostId } = grant;
    const { commandPath, env } = await loadProviderConfig("codex");
    assertActive(life.signal);
    const command = await providerCommand(commandPath, ["logout"], env);
    const verified = await verifyCodexHome(codexHome(env), await protectedRoots(context, hostId, life.signal));
    if (path !== verified.path || identity !== verified.identity || grant.expires <= Date.now() ||
        [...verified.children].some(([name, id]) => !isDynamicCodexArtifact(name) && grant.children.get(name) !== id)) {
      throw new Error("确认已过期或目录已变化，请重新预检。");
    }
    assertActive(life.signal);
    const logout = await runCommand(life, Promise.resolve(command), env).catch(() => null);
    const signedOut = logout?.code === 0;
    const summary = signedOut ? "退出登录成功。" : "退出登录失败。";
    if (!logout || life.disposed) {
      return { ok: false, output: summary, error: "无法确认退出命令是否完成，未执行清理。" };
    }
    let failed = 0;
    let removed = 0;
    const lockedFiles: string[] = [];
    const failedNames: string[] = [];
    try {
      const latest = await loadProviderConfig("codex");
      if (codexHome(latest.env) !== path) throw new Error("目录已变化。");
      await checkProtected(path, await protectedRoots(context, hostId, life.signal));
      if ((await verifyDirectory(path)).identity !== identity) throw new Error("目录已变化。");
      const names = (await readdir(path)).sort((a, b) => {
        const score = (n: string) => /^(?:auth\.json|installation_id|\.codex-global-state\.json)$/i.test(n) ? 0 : 1;
        return score(a) - score(b);
      });
      for (const name of names) {
        if (name.toLowerCase() === "config.toml") continue;
        if (life.disposed || (await verifyDirectory(path)).identity !== identity) throw new Error("目录已变化。");
        const child = join(path, name);
        try {
          const info = await lstat(child, { bigint: true });
          const id = [info.dev, info.ino, info.birthtimeNs].join(":");
          const knownOrDynamic = verified.children.get(name) === id || isDynamicCodexArtifact(name);
          if (!knownOrDynamic || info.isSymbolicLink() || relative(child, await realpath(child))) {
            throw new Error("拒绝删除链接或身份已变化的条目。");
          }
          assertActive(life.signal);
          await rm(child, { recursive: info.isDirectory(), force: false });
          removed++;
        } catch (err) {
          if (isLockableSqliteOrLock(name) && isFileBusyError(err)) {
            lockedFiles.push(name);
          } else {
            failed++;
            failedNames.push(name);
          }
        }
      }
    } catch {
      return { ok: false, output: summary + "已清理 " + removed + " 项。", error: "目录或主机验证失败，已停止清理。" };
    }
    const lockedNote = lockedFiles.length
      ? `（${lockedFiles.length} 个数据库/锁文件正被运行中的 Codex 占用已跳过：${lockedFiles.slice(0, 4).join("、")}${lockedFiles.length > 4 ? " 等" : ""}）`
      : "";
    const error = [
      !signedOut && summary,
      failed && `${failed} 项清理失败（${failedNames.slice(0, 4).join("、")}），请检查文件占用、新增或替换的条目、链接与权限。`,
    ].filter(Boolean).join(" ");
    return {
      ok: signedOut && !failed,
      output: `${summary}已清理 ${removed} 项，保留根 config.toml。${lockedNote}`,
      error: error || undefined,
    };
  }
}
