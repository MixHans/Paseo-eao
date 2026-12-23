import { spawn } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { CliTarget } from "../../shared/cli";
import { assertActive, anySignal, type Lifecycle } from "../lifecycle";

export type Environment = Record<string, string>;
export type Command = { executable: string; args: string[] };
export const paseoHome = () => process.env.PASEO_HOME || join(homedir(), ".paseo");

export function absolutePath(path: string, label: string) {
  if (!path || path !== path.trim() || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path) ||
      /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(path) ||
      (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(path) || /[:*?"<>|]|[. ](?:[\\/]|$)/.test(path.slice(2))))) {
    throw new Error(label + " 必须是有效的本地绝对路径。");
  }
  return resolve(path);
}

export function codexHome(env: Environment) {
  return absolutePath(env.CODEX_HOME ?? join(homedir(), ".codex"), "CODEX_HOME");
}

export async function loadProviderConfig(target: CliTarget) {
  let provider: {command?: unknown; env?: Record<string, unknown>} | undefined;
  try {
    const text = await readFile(join(paseoHome(), "config.json"), "utf8");
    provider = JSON.parse(text).agents?.providers?.[target];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("无法读取主机 CLI 配置，已停止操作。");
    }
  }
  if (provider?.env && (typeof provider.env !== "object" || Array.isArray(provider.env))) {
    throw new Error("CLI 环境配置无效。");
  }
  const env: Environment = Object.create(null);
  for (const entries of [process.env, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, provider?.env ?? {}]) {
    for (const [name, value] of Object.entries(entries)) {
      if (typeof value !== "string" || value.includes("\0")) throw new Error("CLI 环境变量无效。");
      const key = process.platform === "win32" || /^(https?_proxy|npm_config_(prefix|cache))$/i.test(name)
        ? name.toUpperCase() : name;
      env[key] = value;
    }
  }
  env.NO_COLOR = "1";
  if (target === "antigravity") env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  if (target === "codex") env.CODEX_HOME = codexHome(env);
  const commandPath = Array.isArray(provider?.command) ? provider.command[0] : undefined;
  if (provider?.command != null && (typeof commandPath !== "string" || !commandPath.trim())) {
    throw new Error("CLI 命令配置无效。");
  }
  return { commandPath: (commandPath as string | undefined) ?? (target === "codex" ? "codex" : "agy"), env };
}

async function fileAt(path: string) {
  try { return (await stat(path)).isFile() ? await realpath(path) : null; }
  catch { return null; }
}

function pathEntries() {
  return (process.env.PATH || "").split(delimiter).filter(isAbsolute);
}

async function nodeBinary() {
  const name = process.platform === "win32" ? "node.exe" : "node";
  if (basename(process.execPath).toLowerCase() === name) return process.execPath;
  // Do not trust a provider PATH, the current directory or the Electron binary.
  for (const dir of pathEntries()) {
    const bin = await fileAt(join(dir, name));
    if (bin) return bin;
  }
  throw new Error("未找到可用的 Node.js，请将 Node.js 加入主机 PATH。");
}

async function codexInstallation(command: string, env: Environment) {
  const dirs = isAbsolute(command) ? [dirname(command)] : (env.PATH || "").split(delimiter).filter(isAbsolute);
  for (const dir of dirs) {
    const native = await fileAt(isAbsolute(command) ? command : join(dir, process.platform === "win32" ? "codex.exe" : "codex"));
    if (native) {
      const normalized = native.replace(/\\/g, "/");
      const packagePath = /^(.*)\/node_modules\/@openai\/codex\//i.exec(normalized);
      if (packagePath) {
        const parent = resolve(packagePath[1]);
        const prefix = process.platform !== "win32" && basename(parent) === "lib" ? dirname(parent) : parent;
        return { prefix, native };
      }
    }
    // A custom codex.cmd may be next to a dedicated "cli" npm prefix.
    // Never execute the shim or extract executable commands from its text.
    for (const prefix of [dir, join(dir, "cli")]) {
      const script = await fileAt(join(prefix, "node_modules/@openai/codex/bin/codex.js"));
      if (script) return { prefix, script };
    }
    if (native) return { native };
  }
  return {};
}

export async function npmCommand(env: Environment, install: boolean, command = "codex"): Promise<Command> {
  if (install && !env.NPM_CONFIG_PREFIX) {
    const { prefix } = await codexInstallation(command, env);
    if (prefix) {
      env.NPM_CONFIG_PREFIX = prefix;
      if (!env.NPM_CONFIG_CACHE && basename(prefix).toLowerCase() === "cli") {
        const cache = join(dirname(prefix), "npm-cache");
        if ((await stat(cache).catch(() => null))?.isDirectory()) env.NPM_CONFIG_CACHE = cache;
      }
    }
  }
  for (const key of ["NPM_CONFIG_PREFIX", "NPM_CONFIG_CACHE"]) {
    if (env[key] === undefined) continue;
    const path = absolutePath(env[key], key);
    if (parse(path).root === path) throw new Error(key + " 不能使用卷根目录。");
    env[key] = path;
  }
  const node = await nodeBinary();
  const dir = dirname(node);
  const candidates = [
    join(dir, "node_modules/npm/bin/npm-cli.js"),
    join(dir, "../lib/node_modules/npm/bin/npm-cli.js"),
    join(dir, "npm"),
  ];
  for (const path of candidates) {
    const script = await fileAt(path);
    if (script && basename(script) === "npm-cli.js") {
      return { executable: node, args: [script, ...(install
        ? ["install", "-g", "@openai/codex@latest"]
        : ["view", "@openai/codex", "version"])] };
    }
  }
  throw new Error("未找到与 Node.js 同一安装目录的 npm-cli.js。");
}

export async function providerCommand(command: string, args: string[], env: Environment): Promise<Command> {
  if (process.platform !== "win32") return { executable: command, args };
  const dirs = isAbsolute(command) ? [dirname(command)] : (env.PATH || "").split(delimiter).filter(isAbsolute);
  if (!isAbsolute(command) && basename(command) !== command) throw new Error("CLI 相对路径无效。");
  const name = basename(command);
  for (const dir of dirs) {
    const native = await fileAt(join(dir, /\.exe$/i.test(name) ? name : name + ".exe"));
    if (native && /\.exe$/i.test(native)) return { executable: native, args };
    if (/^codex(?:\.cmd|\.bat)?$/i.test(name)) {
      // Bypass npm's shell wrapper completely.
      const { script } = await codexInstallation(join(dir, name), env);
      if (script) return { executable: await nodeBinary(), args: [script, ...args] };
    }
  }
  throw new Error("未找到可直接运行的 CLI，请配置可执行文件或 npm 安装目录。");
}

export function launch(command: Command, env: Environment, interactive = false) {
  return spawn(command.executable, command.args, {
    shell: false, windowsHide: true, env,
    stdio: [interactive ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

export function stripAnsi(value: string) {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r\n/g, "\n");
}

export class OutputTail {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly limit = 256 * 1024) {}
  append(chunk: Buffer) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.limit) {
      const first = this.chunks[0];
      const excess = this.size - this.limit;
      if (first.length > excess) {
        this.chunks[0] = Buffer.from(first.subarray(excess));
        this.size = this.limit;
      } else {
        this.chunks.shift();
        this.size -= first.length;
      }
    }
    if (this.chunks.length > 1024) this.chunks = [Buffer.concat(this.chunks)];
  }
  text() { return stripAnsi(Buffer.concat(this.chunks).toString("utf8")).trim(); }
}

export async function runCommand(
  life: Lifecycle, command: Promise<Command>, env: Environment,
  timeoutMs = 15_000, signal = life.signal, log?: OutputTail,
) {
  const [stdout, stderr] = [new OutputTail(), new OutputTail()];
  const controller = new AbortController();
  const cancellation = anySignal([life.signal, signal, controller.signal]);
  const spec = await command;
  assertActive(cancellation);
  const stopTimer = life.later(timeoutMs, () => controller.abort());
  try {
    const child = launch(spec, env);
    life.ownChild(child, cancellation);
    const code = await life.track(new Promise<number | null>((resolve, reject) => {
      const abort = () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(new Error("命令取消或超时。"));
      };
      cancellation.addEventListener("abort", abort, { once: true });
      child.stdout?.on("data", (b: Buffer) => (log ?? stdout).append(b));
      child.stderr?.on("data", (b: Buffer) => (log ?? stderr).append(b));
      child.once("error", () => reject(new Error("CLI 启动失败。")));
      child.once("close", code => {
        cancellation.removeEventListener("abort", abort);
        resolve(code);
      });
    }));
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally { stopTimer(); }
}

type TargetAction = "login" | "logout" | "update";
export class Operations {
  private readonly children = new Map<CliTarget, Promise<void>>();

  trackLoginChild(target: CliTarget, exited: Promise<void>) {
    this.children.set(target, exited);
    void exited.then(() => { if (this.children.get(target) === exited) this.children.delete(target); });
  }

  // An invalidated login may still be exiting. Don't wait for a lock owned
  // by the new operation, only for the old process handle to close.
  async awaitLoginExit(target: CliTarget, life: Lifecycle) {
    const child = this.children.get(target);
    if (!child) return;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        cleanup();
        reject(new Error("原登录进程尚未退出，请稍后重试。"));
      };
      const cancel = life.later(1500, abort);
      const cleanup = () => { cancel(); life.signal.removeEventListener("abort", abort); };
      life.signal.addEventListener("abort", abort, { once: true });
      void child.then(() => { cleanup(); resolve(); });
    });
  }

  private readonly active = new Map<CliTarget, { action: TargetAction; cancel: () => void }>();

  begin(target: CliTarget, action: TargetAction, cancel = () => {}) {
    const previous = this.active.get(target);
    if (previous?.action === "login" && action !== "update") previous.cancel();
    if (this.active.has(target)) throw new Error("此来源正在执行其他操作，请稍后重试。");
    const entry = { action, cancel };
    this.active.set(target, entry);
    return () => { if (this.active.get(target) === entry) this.active.delete(target); };
  }
}
