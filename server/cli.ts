import type { PluginServerContext } from "@getpaseo/plugin/server";
import { openCleanBrowser } from "../shared/cli";
import { CleanBrowserManager } from "./clean-browser";
import { registerAuth } from "./cli/auth";
import { loadProviderConfig, Operations } from "./cli/runtime";
import { registerUpdates } from "./cli/update";
import { registerUsage } from "./cli/usage";
import { assertActive, Lifecycle } from "./lifecycle";

export function registerCliTools(server: PluginServerContext) {
  const life = new Lifecycle();
  const operations = new Operations();
  const browser = new CleanBrowserManager();
  const invalidate = registerUsage(server, life);
  registerUpdates(server, life, operations);
  registerAuth(server, life, operations, invalidate);

  server.handle(openCleanBrowser, ({ url, proxyUrl }) => life.track((async () => {
    assertActive(life.signal);
    const { env } = await loadProviderConfig("codex");
    assertActive(life.signal);
    const proxy = proxyUrl?.trim() || env.HTTPS_PROXY || env.HTTP_PROXY;
    if (!proxy) return { ok: false, error: "未配置代理，请先设置有效代理。已拒绝直连。" };
    return browser.launch({ url, proxyUrl: proxy });
  })()));

  return async () => { await Promise.all([life.dispose(), browser.dispose()]); };
}
