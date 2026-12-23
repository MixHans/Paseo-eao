import { assertActive } from "../lifecycle";
import { URL } from "node:url";
import * as http from "node:http";
import * as https from "node:https";
import type { ConnectionOptions } from "node:tls";
import type { Duplex } from "node:stream";

interface RequestOptions {
  proxyUrl?: string;
  headers?: Record<string, string>;
  form?: string;
  signal: AbortSignal;
  timeoutMs: number;
}

const MAX_BODY = 1024 * 1024;

// Only fixed, credential-free messages from this helper may reach the UI.
export class HttpsRequestError extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

export async function httpsRequestViaProxy(url: string, options: RequestOptions) {
  // A proxy can accept CONNECT and then stall or reset during TLS negotiation.
  // Reserve time for one fresh tunnel on GET only. Never replay OAuth POST.
  if (!options.proxyUrl || options.form != null) return requestOnce(url, options);
  const deadline = Date.now() + options.timeoutMs;
  try {
    return await requestOnce(url, options, options.timeoutMs / 2);
  } catch (err) {
    const remaining = deadline - Date.now();
    if (!(err instanceof HttpsRequestError) || !err.retryable || options.signal.aborted || remaining <= 0) throw err;
    return requestOnce(url, { ...options, timeoutMs: remaining });
  }
}

function requestOnce(
  url: string, { proxyUrl, headers, form, signal, timeoutMs }: RequestOptions,
  handshakeMs?: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    assertActive(signal);
    const target = new URL(url);
    if (target.protocol !== "https:") throw new Error("只允许 HTTPS 请求。");
    const proxy = proxyUrl ? new URL(proxyUrl) : null;
    if (proxy && (!["http:", "https:"].includes(proxy.protocol) ||
        proxy.pathname !== "/" || proxy.search || proxy.hash)) throw new Error("仅支持 HTTP / HTTPS 代理。");

    let connectReq: http.ClientRequest | undefined;
    let tunnel: Duplex | undefined;
    let request: http.ClientRequest | undefined;
    let response: http.IncomingMessage | undefined;
    let done = false;
    let connected = false;
    const handshakeTimer = handshakeMs == null ? undefined :
      setTimeout(() => finish("代理连接或 TLS 握手超时。", undefined, true), handshakeMs);
    const timer = setTimeout(() => finish("HTTPS 请求超时。"), timeoutMs);
    const abort = () => finish("请求已取消。");
    const fail = (err?: NodeJS.ErrnoException) => {
      const reset = err?.code === "ECONNRESET" || err?.code === "ETIMEDOUT";
      if (proxy && !connected && reset) finish("代理连接或 TLS 握手中断。", undefined, true);
      else finish("HTTPS 连接或响应异常。");
    };
    signal.addEventListener("abort", abort, { once: true });

    function finish(error?: string, body?: Buffer, retryable = false) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(handshakeTimer);
      signal.removeEventListener("abort", abort);
      const status = response?.statusCode;
      const tlsSocket = request?.socket;
      response?.destroy();
      request?.destroy();
      tlsSocket?.destroy();
      tunnel?.destroy();
      connectReq?.destroy();
      if (error || !body || !status) reject(new HttpsRequestError(error ?? "响应异常。", retryable));
      else resolve({ status, body: body.toString("utf8") });
    }

    function send() {
      if (done) return;
      try {
        // With agent:false Node creates a one-shot HTTPS agent. Give TLS the
        // raw CONNECT socket directly: this agent ignores createConnection.
        const transport: ConnectionOptions = {
          ...(tunnel ? { socket: tunnel } : {}),
          servername: target.hostname,
          ALPNProtocols: ["http/1.1"],
          rejectUnauthorized: true,
        };
        request = https.request(target, {
          ...transport,
          agent: false as const,
          method: form == null ? "GET" : "POST",
          headers: {
            ...headers,
            ...(form == null ? {} : {
              "Content-Type": "application/x-www-form-urlencoded",
              "Content-Length": Buffer.byteLength(form),
            }),
            Connection: "close",
          },
        }, res => {
          if (done) { res.destroy(); return; }
          response = res;
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.once("error", fail);
          res.once("aborted", () => fail());
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > MAX_BODY) finish("HTTPS 响应过大。");
            else chunks.push(chunk);
          });
          // The HTTP parser handles framing. Decode UTF-8 once, across chunk boundaries.
          res.once("end", () => res.complete ? finish(undefined, Buffer.concat(chunks)) : fail());
        });
        request.once("socket", socket => socket.once("secureConnect", () => {
          connected = true;
          clearTimeout(handshakeTimer);
        }));
        request.once("error", fail);
        request.once("close", () => { if (!response?.complete) fail(); });
        request.end(form);
      } catch { fail(); }
    }

    if (!proxy) return send();
    try {
      const httpClient = proxy.protocol === "https:" ? https : http;
      const destination = target.hostname + ":" + (target.port || 443);
      const credentials = proxy.username || proxy.password
        ? Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64")
        : null;
      connectReq = httpClient.request({
        hostname: proxy.hostname.replace(/^\[|\]$/g, ""),
        port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: "CONNECT", path: destination, agent: false, rejectUnauthorized: true,
        headers: { Host: destination, ...(credentials ? { "Proxy-Authorization": "Basic " + credentials } : {}) },
      });
      connectReq.once("error", fail);
      connectReq.once("close", () => { if (!tunnel) fail(); });
      connectReq.once("connect", (res, socket, head) => {
        if (done) { socket.destroy(); return; }
        // Node detaches the socket and closes the CONNECT request here.
        connectReq = undefined;
        tunnel = socket;
        socket.once("error", fail);
        if (res.statusCode !== 200 || head.length) return finish("代理拒绝建立安全连接。");
        send();
      });
      connectReq.end();
    } catch { fail(); }
  });
}
