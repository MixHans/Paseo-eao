import { assertActive } from "../lifecycle";
import { URL } from "node:url";
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import type { Duplex } from "node:stream";

interface RequestOptions {
  proxyUrl?: string;
  headers?: Record<string, string>;
  form?: string;
  signal: AbortSignal;
  timeoutMs: number;
}

const MAX_BODY = 1024 * 1024;

export function httpsRequestViaProxy(
  url: string, { proxyUrl, headers, form, signal, timeoutMs }: RequestOptions,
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
    let tlsSocket: tls.TLSSocket | undefined;
    let request: http.ClientRequest | undefined;
    let response: http.IncomingMessage | undefined;
    let done = false;
    const timer = setTimeout(() => finish("HTTPS 请求超时。"), timeoutMs);
    const abort = () => finish("请求已取消。");
    const fail = () => finish("HTTPS 连接或响应异常。");
    signal.addEventListener("abort", abort, { once: true });

    function finish(error?: string, body?: Buffer) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      response?.destroy();
      request?.destroy();
      tlsSocket?.destroy();
      tunnel?.destroy();
      connectReq?.destroy();
      if (error || !body || !response?.statusCode) reject(new Error(error ?? "响应异常。"));
      else resolve({ status: response.statusCode, body: body.toString("utf8") });
    }

    function send() {
      if (done) return;
      try {
        request = https.request(target, {
          method: form == null ? "GET" : "POST",
          headers: {
            ...headers,
            ...(form == null ? {} : {
              "Content-Type": "application/x-www-form-urlencoded",
              "Content-Length": Buffer.byteLength(form),
            }),
            Connection: "close",
          },
          rejectUnauthorized: true,
          ...(tlsSocket ? { createConnection: () => tlsSocket! } : { agent: false as const }),
        }, res => {
          if (done) { res.destroy(); return; }
          response = res;
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.once("error", fail);
          res.once("aborted", fail);
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > MAX_BODY) finish("HTTPS 响应过大。");
            else chunks.push(chunk);
          });
          // The HTTP parser handles framing. Decode UTF-8 once, across chunk boundaries.
          res.once("end", () => res.complete ? finish(undefined, Buffer.concat(chunks)) : fail());
        });
        request.once("error", fail);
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
      connectReq.once("connect", (res, socket, head) => {
        if (done) { socket.destroy(); return; }
        tunnel = socket;
        socket.once("error", fail);
        if (res.statusCode !== 200 || head.length) return finish("代理拒绝建立安全连接。");
        try {
          tlsSocket = tls.connect({ socket, servername: target.hostname, rejectUnauthorized: true });
          tlsSocket.once("error", fail);
          tlsSocket.once("secureConnect", send);
        } catch { fail(); }
      });
      connectReq.end();
    } catch { fail(); }
  });
}
