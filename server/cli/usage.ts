import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getCliUsage, type CliTarget, type CliUsageBar, type CliUsageRow } from "../../shared/cli";
import { assertActive, type Lifecycle } from "../lifecycle";
import { HttpsRequestError, httpsRequestViaProxy } from "./https";
import { codexHome, loadProviderConfig, providerCommand, runCommand } from "./runtime";

function formatDurationLabel(seconds?: number | null): string {
  if (!seconds || !Number.isFinite(seconds)) return "";
  if (seconds <= 6 * 3600) return "5h";
  if (seconds <= 36 * 3600) return "24h";
  if (seconds <= 10 * 86400) return "7d";
  return "30d";
}

function formatResetAtMs(ms: number | null | undefined): string | null {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return null;
  const target = new Date(ms);
  if (Number.isNaN(target.getTime())) return null;
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  const datePart = sameDay
    ? `今天 ${pad(target.getHours())}:${pad(target.getMinutes())}`
    : `${pad(target.getMonth() + 1)}-${pad(target.getDate())} ${pad(target.getHours())}:${pad(target.getMinutes())}`;
  const diffMs = ms - now.getTime();
  if (diffMs <= 60_000) return datePart;
  const totalMins = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  const rel =
    days > 0
      ? `${days}d${hours > 0 ? `${hours}h` : ""}`
      : hours > 0
        ? `${hours}h${mins > 0 ? `${mins}m` : ""}`
        : `${mins}m`;
  return `${datePart}（${rel}后）`;
}

function row(target: CliTarget, status: CliUsageRow["status"], summaryText: string, error?: string): CliUsageRow {
  return { target, status, label: target === "codex" ? "Codex" : "Antigravity", summaryText, primaryPct: null, error };
}

function available(target: CliTarget, bars: CliUsageBar[]): CliUsageRow {
  const parts = bars.map(b => b.label + " " + b.pct + "%");
  return {
    ...row(target, "available", parts.join(" · ") || "无可用数据"),
    bars, primaryPct: bars.length ? Math.max(...bars.map(b => b.pct)) : null,
    resetLines: bars.map((b, i) => parts[i] + (b.resetText ? " · 重置 " + b.resetText : "")),
  };
}

type Window = { used_percent?: number; limit_window_seconds?: number; reset_at?: number };
export function codexUsage(data: { rate_limit?: { primary_window?: Window; secondary_window?: Window } }) {
  const windows = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window]
    .filter((w): w is Window => !!w && Number.isFinite(w.used_percent) && w.used_percent! >= 0 && w.used_percent! <= 100)
    .sort((a, b) => (a.limit_window_seconds ?? Infinity) - (b.limit_window_seconds ?? Infinity));
  return available("codex", windows.map(w => ({
    label: formatDurationLabel(w.limit_window_seconds) || "额度",
    pct: Math.round(w.used_percent!), resetText: formatResetAtMs(w.reset_at ? w.reset_at * 1000 : null),
  })));
}

async function fetchCodexUsageDirect(life: Lifecycle) {
  const { env } = await loadProviderConfig("codex");
  const notLoggedIn = row("codex", "not_logged_in", "未登录");
  let auth;
  try {
    const text = await readFile(join(codexHome(env), "auth.json"), { encoding: "utf8", signal: life.signal });
    auth = JSON.parse(text)?.tokens;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return notLoggedIn;
    return row("codex", "error", "获取失败", "当前 Codex 凭据不可读。");
  }
  if (!auth || typeof auth.access_token !== "string" || !auth.access_token) return notLoggedIn;
  const headers: Record<string, string> = {
    Authorization: "Bearer " + auth.access_token, Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  };
  if (typeof auth.account_id === "string" && auth.account_id) headers["ChatGPT-Account-Id"] = auth.account_id;
  const result = await httpsRequestViaProxy("https://chatgpt.com/backend-api/wham/usage", {
    headers, proxyUrl: env.HTTPS_PROXY || env.HTTP_PROXY, signal: life.signal, timeoutMs: 8_000,
  });
  if (result.status === 401 || result.status === 403) return row("codex", "not_logged_in", "登录已过期");
  if (result.status < 200 || result.status >= 300) return row("codex", "error", "获取失败", "HTTP " + result.status);
  return codexUsage(JSON.parse(result.body));
}

type Bucket = { id?: string; name?: string; window?: string; remaining_fraction?: number; reset_time?: string };
export function antigravityUsage(data: {
  error?: string; command?: { data?: { groups?: Array<{name?: string; buckets?: Bucket[]}> } };
}) {
  if (data.error) {
    return /not (logged|signed) in|unauthenticated|login required/i.test(data.error)
      ? row("antigravity", "not_logged_in", "未登录")
      : row("antigravity", "error", "获取失败", "CLI 未能返回额度。");
  }
  const seen = new Set<string>();
  const groups = data.command?.data?.groups ?? [];
  const buckets = groups.flatMap(group => (group.buckets ?? []).flatMap(b => {
    const value = b?.remaining_fraction;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return [];
    const id = (b.id || b.name || group.name || "").toLowerCase();
    const key = JSON.stringify([id, b.window?.toLowerCase() ?? ""]);
    if (seen.has(key)) return [];
    seen.add(key);
    const raw = id + " " + (b.window ?? "").toLowerCase();
    const third = raw.includes("3p");
    const order = /5h/.test(raw) ? 0 : /day|24h/.test(raw) ? 1 : /week|wk|7d/.test(raw) ? 2 : /month|30d/.test(raw) ? 3 : 4;
    const label = (third ? "3P " : "") + (["5h", "24h", "7d", "30d"][order] || (b.window || b.name || "额度").slice(0, 8));
    const bar = { label, pct: Math.round((1 - value) * 100), resetText: formatResetAtMs(Date.parse(b.reset_time || "")) };
    return [{ bar, order, third, gemini: /gemini/i.test(id + " " + group.name) }];
  }));
  const hasGemini = buckets.some(b => b.gemini);
  return available("antigravity", buckets.filter(b => !hasGemini || b.gemini || (b.third && b.bar.pct > 0))
    .sort((a, b) => a.order - b.order).slice(0, 3).map(b => b.bar));
}

async function fetchAntigravityUsageDirect(life: Lifecycle) {
  const { commandPath, env } = await loadProviderConfig("antigravity");
  const command = providerCommand(commandPath, ["-p", "/usage", "--output-format", "json"], env);
  const result = await runCommand(life, command, env, 12_000);
  if (result.code !== 0 && /not (logged|signed) in|unauthenticated|login required/i.test(result.stderr)) {
    return row("antigravity", "not_logged_in", "未登录");
  }
  const text = result.stdout;
  return antigravityUsage(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
}

export function registerUsage(server: PluginServerContext, life: Lifecycle) {
  const pending = new Map<CliTarget, Promise<void>>();
  const cache = new Map<CliTarget, CliUsageRow>();
  const targets: CliTarget[] = ["codex", "antigravity"];
  let fetchedAt: string | null = null;

  function refreshOne(target: CliTarget) {
    const existing = pending.get(target);
    if (existing) return existing;
    const task = life.track((target === "codex" ? fetchCodexUsageDirect(life) : fetchAntigravityUsageDirect(life))
      .catch(err => row(target, "error", "获取失败",
        err instanceof HttpsRequestError ? err.message : "请检查登录状态、CLI 配置及网络。"))
      .then(result => {
        // The promise identity is the generation token. Invalidated work cannot commit.
        if (life.disposed || pending.get(target) !== task) return;
        pending.delete(target);
        cache.set(target, result);
        fetchedAt = new Date().toISOString();
      }));
    pending.set(target, task);
    return task;
  }
  server.handle(getCliUsage, async ({ refresh, target }) => {
    assertActive(life.signal);
    if (refresh) await Promise.all((target ? [target] : targets).map(refreshOne));
    return { fetchedAt, rows: targets.map(t => cache.get(t) ?? row(t, "not_fetched", "点击右侧刷新")) };
  });
  return (target: CliTarget) => {
    pending.delete(target);
    cache.delete(target);
    if (!cache.size) fetchedAt = null;
  };
}
