import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import {
  cancelCliUpdate, checkCliVersions, pollCliUpdate, startCliUpdate,
  type CliTarget, type CliUpdateJob, type CliVersionItem,
} from "../../shared/cli";
import { assertActive, anySignal, type Lifecycle } from "../lifecycle";
import { loadProviderConfig, npmCommand, OutputTail, providerCommand, runCommand, type Operations } from "./runtime";

const UPDATE_TIMEOUT = 5 * 60_000;

function parseSemver(text: string) {
  return text.match(/(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
}

export function compareSemver(a: string, b: string) {
  const split = (v: string) => v.split("+", 1)[0].split(/-(.*)/, 2);
  const [mainA, preA] = split(a);
  const [mainB, preB] = split(b);
  const compare = (left: string, right: string) => {
    const nums = [/^\d+$/.test(left), /^\d+$/.test(right)];
    if (nums[0] && nums[1]) return Math.sign(Number(left) - Number(right));
    if (nums[0] !== nums[1]) return nums[0] ? -1 : 1;
    return left === right ? 0 : left < right ? -1 : 1;
  };
  const left = mainA.split(".");
  const right = mainB.split(".");
  for (let i = 0; i < 3; i++) {
    const diff = compare(left[i], right[i]);
    if (diff) return diff;
  }
  if (!preA || !preB) return preA === preB ? 0 : preA ? -1 : 1;
  const l = preA.split(".");
  const r = preB.split(".");
  for (let i = 0; i < Math.min(l.length, r.length); i++) {
    const diff = compare(l[i], r[i]);
    if (diff) return diff;
  }
  return l.length - r.length;
}

type Config = Awaited<ReturnType<typeof loadProviderConfig>>;
async function probe(life: Lifecycle, { commandPath, env }: Config, remote: boolean, signal = life.signal) {
  try {
    const command = remote ? npmCommand({ ...env }, false) : providerCommand(commandPath, ["--version"], env);
    const result = await runCommand(life, command, env, remote ? 18_000 : 15_000, signal);
    return result.code === 0 ? parseSemver(remote ? result.stdout : result.stdout + "\n" + result.stderr) : null;
  } catch { return null; }
}

async function checkSingleVersion(life: Lifecycle, target: CliTarget): Promise<CliVersionItem> {
  const codex = target === "codex";
  const item: CliVersionItem = {
    target, label: codex ? "Codex CLI" : "Antigravity CLI", commandPath: "",
    currentVersion: null, latestVersion: null, hasUpdate: null, supportsRemoteCheck: codex,
    note: codex ? "使用主机 npm 全局安装目录或配置的 NPM_CONFIG_PREFIX。"
      : "Antigravity CLI 通过原生 update 命令直接检测并升级。",
  };
  try {
    const config = await loadProviderConfig(target);
    item.commandPath = config.commandPath;
    const [local, latest] = await Promise.all([probe(life, config, false), codex ? probe(life, config, true) : null]);
    item.currentVersion = local;
    item.latestVersion = latest;
    if (local && latest) item.hasUpdate = compareSemver(local, latest) < 0;
    const errors = [!local && "无法读取本地版本，请检查 CLI 配置。", codex && !latest && "无法查询最新版本，请检查 npm 与网络。"];
    item.error = errors.filter(Boolean).join(" ") || undefined;
  } catch { item.error = "无法读取 CLI 配置。"; }
  return item;
}

function cleanLog(value: string) {
  return value.replace(/https?:\/\/\S+/gi, "[链接已隐藏]")
    .replace(/\b(?:bearer|authorization|\w*(?:token|password|secret|api_key))\b[^\n]*/gi, "[凭据已隐藏]")
    .replace(/\b(?:sk-|npm_)[\w-]+/g, "[凭据已隐藏]");
}

export function registerUpdates(server: PluginServerContext, life: Lifecycle, operations: Operations) {
  const jobs = new Map<string, { job: CliUpdateJob; log: OutputTail; cancel: () => void }>();
  const get = (id: string) => {
    const entry = jobs.get(id);
    if (!entry) throw new Error("更新任务不存在或已过期");
    return entry;
  };
  function snapshot(id: string) {
    const { job, log } = get(id);
    return { ...job, output: cleanLog(log.text()) || job.output };
  }
  server.handle(checkCliVersions, async () => ({
    items: await life.track(Promise.all([checkSingleVersion(life, "codex"), checkSingleVersion(life, "antigravity")])),
    checkedAt: new Date().toISOString(),
  }));
  server.handle(startCliUpdate, async ({ target }) => {
    assertActive(life.signal);
    for (const { job } of jobs.values()) {
      if (job.target === target && job.status === "running") return snapshot(job.jobId);
    }
    const release = operations.begin(target, "update");
    const jobId = randomUUID();
    const job: CliUpdateJob = {
      jobId, target, status: "running", beforeVersion: null, afterVersion: null, output: "正在准备更新环境…",
    };
    const log = new OutputTail();
    const controller = new AbortController();
    const signal = anySignal([controller.signal, life.signal]);
    const stopTimer = life.later(UPDATE_TIMEOUT, () => finish("更新已超过 5 分钟，已中止。"));
    function finish(error?: string) {
      if (job.status !== "running") return;
      job.status = error ? "failed" : "succeeded";
      job.output = error || "更新命令已执行完成。";
      job.error = error;
      stopTimer();
      controller.abort();
      if (!life.disposed) life.later(120_000, () => jobs.delete(jobId));
    }
    jobs.set(jobId, { job, log, cancel: () => finish("已取消更新。") });
    life.track((async () => {
      try {
        await operations.awaitLoginExit(target, life);
        assertActive(signal);
        const config = await loadProviderConfig(target);
        assertActive(signal);
        const { commandPath, env } = config;
        job.beforeVersion = await probe(life, config, false, signal);
        assertActive(signal);
        const cmd = target === "codex" ? npmCommand(env, true, commandPath) : providerCommand(commandPath, ["update"], env);
        const result = await runCommand(life, cmd, env, UPDATE_TIMEOUT, signal, log);
        assertActive(signal);
        job.afterVersion = await probe(life, config, false, signal);
        assertActive(signal);
        finish(result.code === 0 ? undefined : "更新失败，退出码 " + (result.code ?? "未知") + "。如文件被占用，请先关闭相关外部会话。");
      } catch (err) {
        finish(err instanceof Error ? cleanLog(err.message) : "更新失败。");
      } finally { release(); }
    })());
    return snapshot(jobId);
  });
  server.handle(pollCliUpdate, async ({ jobId }) => snapshot(jobId));
  server.handle(cancelCliUpdate, async ({ jobId }) => {
    const entry = get(jobId);
    if (entry.job.status !== "running") return { ok: false };
    entry.cancel();
    return { ok: true };
  });
  life.signal.addEventListener("abort", () => {
    for (const job of jobs.values()) job.cancel();
    jobs.clear();
  }, { once: true });
}
