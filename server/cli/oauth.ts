import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, open, unlink } from "node:fs/promises";
import * as http from "node:http";
import { join } from "node:path";
import type { Lifecycle } from "../lifecycle";
import { httpsRequestViaProxy } from "./https";
import { verifyDirectory } from "./reset";
import { codexHome, loadProviderConfig, type Environment } from "./runtime";

const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";
const redirectUri = "http://127.0.0.1:1455/auth/callback";
const validHost = /^(?:127\.0\.0\.1|localhost):1455$/i;
const callbackPattern = /^http:\/\/(?:127\.0\.0\.1|localhost):1455\/auth\/callback\?[^#]*$/i;

export function createOAuth(env: Environment) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", state,
    scope: "openid profile email offline_access api.connectors.read api.connectors.invoke",
    id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "codex_cli_rs",
  });
  return {
    url: "https://auth.openai.com/oauth/authorize?" + params,
    verifier, state, home: codexHome(env), proxyUrl: env.HTTPS_PROXY || env.HTTP_PROXY,
  };
}

type OAuth = ReturnType<typeof createOAuth>;
type Authorization = { code: string } | { denied: true };
export function parseAuthorization(value: string, state: string, raw = false): Authorization | null {
  if (!value || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) return null;
  const validCode = (code: string | null): code is string => !!code && /^[\w.~-]+$/.test(code);
  if (raw) return validCode(value) ? { code: value } : null;
  if (!state || !callbackPattern.test(value)) return null;
  const url = new URL(value);
  if (url.pathname !== "/auth/callback") return null;
  const params = url.searchParams;
  if (new Set(params.keys()).size !== params.size) return null;
  const actual = Buffer.from(params.get("state") || "");
  const expected = Buffer.from(state);
  if (actual.length !== expected.length || !actual.length || !timingSafeEqual(expected, actual)) return null;
  if (params.has("error")) return !params.has("code") && params.get("error") ? { denied: true } : null;
  const code = params.get("code");
  return validCode(code) ? { code } : null;
}

export function parseCallback(req: http.IncomingMessage, state: string): Authorization | null {
  const path = req.url;
  if (req.method !== "GET" || !validHost.test(req.headers.host || "") ||
      req.headersDistinct.host?.length !== 1 || !path?.startsWith("/auth/callback?") ||
      path.length > 4096 || req.headers["transfer-encoding"] || Number(req.headers["content-length"] || "0") !== 0) return null;
  return parseAuthorization("http://" + req.headers.host + path, state);
}

export function respond(res: http.ServerResponse, ok: boolean) {
  res.writeHead(ok ? 200 : 400, {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", Connection: "close",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(ok ? "<!doctype html><meta charset=utf-8><h2>授权成功，可以关闭此页并返回 Paseo。</h2>"
    : "<!doctype html><meta charset=utf-8><h2>授权失败，请返回 Paseo 查看状态。</h2>");
}

export function listenCallback(
  life: Lifecycle, handle: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const server = http.createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, handle);
  server.maxConnections = 8;
  server.setTimeout(25_000, socket => socket.destroy());
  let closing = false;
  let clearDeadline: (() => void) | undefined;
  const force = () => close(true);
  function close(immediate = false) {
    if (!closing) {
      closing = true;
      server.close();
      if (!immediate && !life.disposed) clearDeadline = life.later(1500, force);
    }
    if (immediate) server.closeAllConnections();
  }
  life.signal.addEventListener("abort", force, { once: true });
  const ready = new Promise<boolean>(resolve => {
    server.once("close", () => {
      clearDeadline?.();
      life.signal.removeEventListener("abort", force);
      resolve(false);
    });
    server.on("error", () => { close(true); resolve(false); });
    server.listen(1455, "127.0.0.1", () => {
      if (closing || life.disposed) { server.close(); server.closeAllConnections(); return resolve(false); }
      resolve(true);
    });
  });
  return { close, ready };
}

function decodeJwtPayload(token?: string): Record<string, unknown> | null {
  if (!token) return null;
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}
export async function writeAuth(home: string, data: unknown, isCurrent: () => boolean) {
  const check = () => { if (!isCurrent()) throw new Error("授权已取消。"); };
  check();
  await mkdir(home, { recursive: true, mode: 0o700 });
  check();
  const original = await verifyDirectory(home);
  check();
  const temp = join(home, ".auth-" + randomUUID() + ".tmp");
  const handle = await open(temp, "wx", 0o600);
  let committed = false;
  try {
    try {
      check();
      await handle.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8");
      check();
      await handle.sync();
    } finally { await handle.close(); }
    check();
    if ((await verifyDirectory(home)).identity !== original.identity) throw new Error("凭据目录已变化。");
    // Cancellation cannot interleave between this last guard and the atomic commit.
    check();
    renameSync(temp, join(home, "auth.json"));
    committed = true;
  } finally {
    if (!committed && (await verifyDirectory(home)).identity === original.identity) await unlink(temp).catch(() => {});
  }
}

export async function exchangeOAuth(
  pkce: OAuth, code: string, signal: AbortSignal, isCurrent: () => boolean,
) {
  const form = new URLSearchParams({
    grant_type: "authorization_code", code, redirect_uri: redirectUri,
    client_id: clientId, code_verifier: pkce.verifier,
  }).toString();
  const resp = await httpsRequestViaProxy("https://auth.openai.com/oauth/token", {
    form, signal, proxyUrl: pkce.proxyUrl, timeoutMs: 20_000,
  });
  if (!isCurrent()) return false;
  if (resp.status < 200 || resp.status >= 300) return false;
  const tokenJson = JSON.parse(resp.body);
  if (typeof tokenJson?.access_token !== "string" || !tokenJson.access_token) return false;
  const idClaims = decodeJwtPayload(tokenJson.id_token);
  const accessClaims = decodeJwtPayload(tokenJson.access_token);
  const idAuth = (idClaims?.["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  const accessAuth = (accessClaims?.["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  const accountId =
    (typeof idAuth["chatgpt_account_id"] === "string" && idAuth["chatgpt_account_id"]) ||
    (typeof accessAuth["chatgpt_account_id"] === "string" && accessAuth["chatgpt_account_id"]) ||
    undefined;
  const loginOwnerId =
    (typeof idAuth["chatgpt_user_id"] === "string" && idAuth["chatgpt_user_id"]) ||
    (typeof accessAuth["chatgpt_user_id"] === "string" && accessAuth["chatgpt_user_id"]) ||
    (typeof idClaims?.["sub"] === "string" && idClaims["sub"]) ||
    undefined;

  const authPayload = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: tokenJson.id_token ?? "",
      access_token: tokenJson.access_token,
      refresh_token: tokenJson.refresh_token ?? "",
      oauth_provenance: {
        issuer: "https://auth.openai.com",
        client_id: clientId,
      },
      ...(loginOwnerId ? { login_owner_id: loginOwnerId } : {}),
      ...(accountId ? { account_id: accountId } : {}),
    },
    last_refresh: new Date().toISOString(),
  };
  const { env } = await loadProviderConfig("codex");
  if (!isCurrent() || codexHome(env) !== pkce.home) return false;
  await writeAuth(pkce.home, authPayload, isCurrent);
  return isCurrent();
}
