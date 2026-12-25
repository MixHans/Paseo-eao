import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as contracts from "../shared/cli.ts";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../server/", import.meta.url));
const compiled = new Map();
const forbidden = () => assert.fail("unexpected external operation");
function harness(base, overrides = {}) {
  const env = { PASEO_HOME: join(base, "paseo"), CODEX_HOME: join(base, ".codex"), LOCALAPPDATA: base };
  const fakeProcess = {
    platform: process.platform, cwd: () => join(base, "cwd"), env,
    execPath: join(base, "bin", process.platform === "win32" ? "node.exe" : "node"),
    kill: forbidden,
  };
  const deps = {
    "node:child_process": { spawn: forbidden }, "node:net": { createConnection: forbidden },
    "node:http": { createServer: forbidden, request: forbidden }, "node:https": { request: forbidden },
    "node:tls": { connect: forbidden },
    "node:os": { ...require("node:os"), homedir: () => join(base, "home"), tmpdir: () => base },
    "../host-client": { withHostClient: forbidden }, "../../shared/cli": contracts, "../shared/cli": contracts,
    ...overrides,
  };
  const cache = new Map();
  function load(name, from = root) {
    if (deps[name]) return deps[name];
    if (!name.startsWith(".")) return require(name);
    const path = resolve(from, name + ".ts");
    if (cache.has(path)) return cache.get(path);
    if (!compiled.has(path)) {
      const js = ts.transpileModule(readFileSync(path, "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      }).outputText;
      compiled.set(path, Function("exports", "require", "process", js));
    }
    const out = {};
    compiled.get(path)(out, n => load(n, dirname(path)), fakeProcess);
    cache.set(path, out);
    return out;
  }
  return { load, env, fakeProcess, deps };
}
async function sample(t) {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, "archive-cli-unit-"));
  t.after(async () => {
    assert.equal(dirname(await realpath(dir)), parent);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
function handlers() {
  const rpc = {};
  const server = { handle: (c, fn) => { rpc[c.name] = async (input, context = {}) => c.output.parse(await fn(c.input.parse(input), context)); } };
  return { rpc, server };
}

test("Codex callbacks bind loopback method, path, host, length, single parameters and non-empty state", () => {
  const { parseAuthorization, parseCallback } = harness(root).load("./cli/oauth");
  const valid = "http://localhost:1455/auth/callback?state=nonce&code=ok";
  assert.deepEqual(parseAuthorization(valid, "nonce"), { code: "ok" });
  for (const value of [
    valid + "&state=nonce", valid + "&code=ok", valid + "&error=no", valid + "#bad",
    valid.replace("localhost", "example.invalid"), valid.replace("http:", "https:"),
    valid.replace("nonce", ""), valid.replace("nonce", "other"), valid.replace("state=nonce&", ""),
    valid.replace("code=ok", "error=fail&error=again"), valid.replace("code=ok", "code="),
    valid.replace("/auth/", "/test/../auth/"), "http:/invalid", "code=token", "bare-code",
  ]) assert.equal(parseAuthorization(value, "nonce"), null, value);
  assert.equal(parseAuthorization(valid, "", true), null);
  assert.equal(parseAuthorization("http:/bad", "nonce", true), null);
  assert.deepEqual(parseAuthorization("one-raw_code.2", "nonce", true), { code: "one-raw_code.2" });
  const request = {
    method: "GET", headers: { host: "localhost:1455" }, headersDistinct: { host: ["localhost:1455"] },
    url: "/auth/callback?state=nonce&error=%3Cscript%3E",
  };
  assert.deepEqual(parseCallback(request, "nonce"), { denied: true });
  for (const patch of [{ method: "POST" }, { headers: { host: "evil" } }, { headersDistinct: { host: ["a", "b"] } },
    { url: request.url + "x".repeat(4096) }, { url: "/auth/callback?error=fail" }]) {
    assert.equal(parseCallback({ ...request, ...patch }, "nonce"), null);
  }
});

function loginFixture(base, exchange) {
  const events = [];
  let callback;
  const env = harness(base, {
    "./https": { httpsRequestViaProxy: exchange },
    "node:http": {
      createServer(_, fn) {
        callback = fn;
        return Object.assign(new EventEmitter(), {
          setTimeout() {}, listen(port, host, ready) { assert.equal(port, 1455); assert.equal(host, "127.0.0.1"); ready(); },
          close() { events.push("close"); this.emit("close"); },
          closeAllConnections() { events.push("force"); },
        });
      },
    },
  });
  const { rpc, server } = handlers();
  const life = new (env.load("./lifecycle").Lifecycle)();
  const actions = new (env.load("./cli/runtime").Operations)();
  env.load("./cli/auth").registerAuth(server, life, actions, () => {});
  function request(query) {
    let response;
    callback({
      method: "GET", headers: { host: "localhost:1455" }, headersDistinct: { host: ["localhost:1455"] },
      url: "/auth/callback?" + query,
    }, {
      writeHead(status, headers) { response = { status, headers }; },
      end(body) { response.body = body; events.push("end"); },
    });
    return () => response;
  }
  return { rpc, life, request, events, actions, home: env.env.CODEX_HOME };
}

test("OAuth error never reflects callback contents, state errors preserve pending login, end precedes close", async t => {
  const { rpc, life, request, events } = loginFixture(await sample(t), forbidden);
  const login = await rpc["start-cli-login"]({ target: "codex" });
  const state = new URL(login.url).searchParams.get("state");
  const query = "error=%3Cscript%3Esecret&state=";
  const error = request(query + "wrong")();
  assert.equal(error.status, 400);
  assert.equal(error.headers["Cache-Control"], "no-store");
  assert.equal(error.headers["Referrer-Policy"], "no-referrer");
  assert.match(error.headers["Content-Security-Policy"], /default-src 'none'/);
  assert.doesNotMatch(error.body, /script|secret/);
  assert.equal((await rpc["poll-cli-login"](login)).status, "pending");
  assert.doesNotMatch(request(query + state)().body, /script|secret/);
  assert.deepEqual(events, ["end", "end", "close"]);
  const failed = await rpc["poll-cli-login"](login);
  assert.equal(failed.status, "failed");
  assert.equal(failed.url, null);
  assert.doesNotMatch(JSON.stringify(failed), /secret/);
  await life.dispose();
});

for (const action of ["cancel", "replacement", "dispose"]) {
  test("OAuth exchange is consumed once, no credential commit after " + action, async t => {
    let calls = 0;
    const pending = Promise.withResolvers();
    const { rpc, life, request, events, home } = loginFixture(await sample(t), async () => {
      calls++;
      return pending.promise;
    });
    const login = await rpc["start-cli-login"]({ target: "codex" });
    const state = new URL(login.url).searchParams.get("state");
    const input = { ...login, mode: "raw", code: "redacted" };
    const submission = rpc["submit-cli-login-code"](input);
    assert.equal((await rpc["submit-cli-login-code"](input)).ok, false);
    assert.equal(request("state=" + state + "&code=dup")().status, 400);
    assert.equal(calls, 1);
    let disposing;
    if (action === "dispose") disposing = life.dispose();
    else if (action === "replacement") await rpc["start-cli-login"]({ target: "codex" });
    else await rpc["cancel-cli-login"](login);
    pending.resolve({ status: 200, body: JSON.stringify({ access_token: "private" }) });
    assert.equal((await submission).ok, false);
    assert.ok(events.includes("force"));
    await assert.rejects(stat(join(home, "auth.json")), { code: "ENOENT" });
    await (disposing ?? life.dispose());
  });
}

test("OAuth exchange failures hide token endpoint content and terminal login clears URL", async t => {
  const { rpc, life } = loginFixture(await sample(t), async () => ({ status: 401, body: "<script>confidential" }));
  const session = await rpc["start-cli-login"]({ target: "codex" });
  const result = await rpc["submit-cli-login-code"]({ ...session, code: "token", mode: "raw" });
  const after = await rpc["poll-cli-login"](session);
  assert.equal(result.ok, false);
  assert.equal(after.url, null);
  assert.doesNotMatch(JSON.stringify({ result, after }), /script|confidential/);
  await life.dispose();
});

test("credential commit is atomic, cancellation before rename preserves previous file and cleans temporary file", async t => {
  const base = await sample(t);
  const { load, env } = harness(base);
  const { writeAuth } = load("./cli/oauth");
  const file = join(env.CODEX_HOME, "auth.json");
  await writeAuth(env.CODEX_HOME, { id: 1 }, () => true);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  let checks = 0;
  await assert.rejects(writeAuth(env.CODEX_HOME, { id: 2 }, () => ++checks < 7), /取消/);
  assert.deepEqual(await readdir(env.CODEX_HOME), ["auth.json"]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { id: 1 });
});

test("reset requires dedicated directory, real ancestors, project exclusions and one-time host/path binding", async t => {
  const base = await sample(t);
  const { load, env } = harness(base, {
    "../host-client": { withHostClient: async (_, fn, host, projectless) => {
      assert.equal(host, "self");
      assert.equal(projectless, true);
      return fn({ listProjects: async () => ({ projects: [] }), fetchWorkspaces: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) });
    } },
  });
  const { CodexReset, verifyCodexHome } = load("./cli/reset");
  const home = env.CODEX_HOME;
  await mkdir(home);
  await assert.rejects(verifyCodexHome(home, []), /专用目录/);
  await writeFile(join(home, "auth.json"), '{"auth_mode":"chatgpt"}');
  await assert.rejects(verifyCodexHome("relative", []), /绝对路径/);
  await assert.rejects(verifyCodexHome(home, [join(home, "project")]), /保护/);
  await assert.rejects(verifyCodexHome(base, []), /保护/);
  const link = join(base, "junction");
  await symlink(base, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(verifyCodexHome(join(link, ".codex"), []), /链接/);
  const reset = new CodexReset();
  const input = await reset.prepare({}, "self", new AbortController().signal);
  assert.equal(input.codexHome, home);
  assert.throws(() => reset.consume({ ...input, hostId: "other" }), /无效/);
  assert.throws(() => reset.consume({ ...input, codexHome: base }), /无效/);
  reset.consume(input);
  assert.throws(() => reset.consume(input), /无效/);
});

test("Codex reset checks the directory before logout, preserves root config and reports logout failure even after cleanup", async t => {
  const base = await sample(t);
  const { load, env, deps } = harness(base);
  const runtime = load("./cli/runtime");
  let calls = 0;
  let roots = [];
  deps["./runtime"] = {
    ...runtime,
    providerCommand: async () => ({ executable: "codex-test", args: ["logout"] }),
    runCommand: async () => { calls++; return { code: 2 }; },
  };
  deps["../host-client"] = { withHostClient: async (_, fn) => fn({
    listProjects: async () => ({ projects: roots.map(projectRootPath => ({ projectRootPath })) }),
    fetchWorkspaces: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
  }) };
  const home = env.CODEX_HOME;
  await mkdir(join(home, "sessions"), { recursive: true });
  await writeFile(join(home, "CONFIG.toml"), "keep");
  const life = new (load("./lifecycle").Lifecycle)();
  const reset = new (load("./cli/reset").CodexReset)();
  const token = reset.consume(await reset.prepare({}, "self", life.signal));
  roots = [home];
  await assert.rejects(reset.perform({}, token, life), /保护/);
  assert.equal(calls, 0);
  roots = [];
  const result = await reset.perform({}, reset.consume(await reset.prepare({}, "self", life.signal)), life);
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  assert.match(result.output, /退出登录失败/);
  assert.deepEqual(await readdir(home), ["CONFIG.toml"]);
  await life.dispose();
});

test("usage distinguishes no windows, 0%, invalid and duplicate third-party buckets", () => {
  const { codexUsage, antigravityUsage } = harness(root).load("./cli/usage");
  assert.equal(codexUsage({}).primaryPct, null);
  assert.equal(codexUsage({ rate_limit: { primary_window: { used_percent: 0 } } }).primaryPct, 0);
  assert.equal(antigravityUsage({}).summaryText, "无可用数据");
  const buckets = [
    { id: "gemini-bad", remaining_fraction: -1 }, { id: "3p-5h", remaining_fraction: 0.8 },
    { id: "3p-5h", remaining_fraction: 0.8 }, { id: "gemini-week", remaining_fraction: 1 },
  ];
  const data = antigravityUsage({ command: { data: { groups: [{ name: "Gemini", buckets }] } } });
  assert.deepEqual(data.bars.map(b => b.pct), [20, 0]);
});

test("explicit missing CODEX_HOME never reads alternate auth, and usage never writes another tool's state", async t => {
  const base = await sample(t);
  const reads = [];
  const { load, env } = harness(base, { "node:fs/promises": {
    ...require("node:fs/promises"), writeFile: forbidden, utimes: forbidden,
    readFile(file, ...args) { reads.push(file); return readFile(file, ...args); },
  } });
  const life = new (load("./lifecycle").Lifecycle)();
  const { rpc, server } = handlers();
  load("./cli/usage").registerUsage(server, life);
  const { rows } = await rpc["get-cli-usage"]({ target: "codex", refresh: true });
  assert.equal(rows[0].status, "not_logged_in");
  assert.deepEqual(reads, [join(env.PASEO_HOME, "config.json"), join(env.CODEX_HOME, "auth.json")]);
  await life.dispose();
});

test("source mutual exclusion, bounded output, prerelease order and stdin validation", () => {
  const { load } = harness(root);
  const { Operations, OutputTail } = load("./cli/runtime");
  const operations = new Operations();
  const release = operations.begin("codex", "login", () => release());
  assert.throws(() => operations.begin("codex", "update"), /其他操作/);
  const logout = operations.begin("codex", "logout");
  assert.throws(() => operations.begin("codex", "login"), /其他操作/);
  logout();
  const tail = new OutputTail(10);
  tail.append(Buffer.from("1234"));
  tail.append(Buffer.from("abcdefghijk"));
  assert.equal(tail.text(), "bcdefghijk");
  const { compareSemver } = load("./cli/update");
  assert.ok(compareSemver("1.0.0-beta.2", "1.0.0-beta.10") < 0);
  assert.ok(compareSemver("1.0.0", "1.0.0-beta.10") > 0);
  const { validStdinCode } = load("./cli/auth");
  for (const code of ["", "\rmalformed", "x\ny", "\0", "0".repeat(4097)]) assert.equal(validStdinCode(code), false);
  assert.ok(validStdinCode("ok"));
});

// Test-only self-signed identity for the reserved name example.invalid.
// The client trusts it for this loopback fixture only.
const cert = `-----BEGIN CERTIFICATE-----
MIIBQjCB6aADAgECAgEBMAoGCCqGSM49BAMCMBoxGDAWBgNVBAMMD2V4YW1wbGUu
aW52YWxpZDAgFw0yMDAxMDEwMDAwMDBaGA8yMTIwMDEwMTAwMDAwMFowGjEYMBYG
A1UEAwwPZXhhbXBsZS5pbnZhbGlkMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE
wV+SHsXUlg3/ALLjBlAAy/eQ+IRtM52o6IfGV7H17ZPT8E3bJ3bZC4q2QCCJr7jM
jJnesDlUq90dWJGd9Cl8MaMeMBwwGgYDVR0RBBMwEYIPZXhhbXBsZS5pbnZhbGlk
MAoGCCqGSM49BAMCA0gAMEUCIQDSh73EFP9VVBOGoBrH0h/Vw8fHQUNMlyfLTWBl
fcG2OwIgcvTNb2389BLg6dINlXsyoA9cwBcVxB0NHzAmg0PGfos=
-----END CERTIFICATE-----`;
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgq3od6fbP5xJjKZvD
AELW1rLjaTaErNRMmERR6KKgg1KhRANCAATBX5IexdSWDf8AsuMGUADL95D4hG0z
najoh8ZXsfXtk9PwTdsndtkLirZAIImvuMyMmd6wOVSr3R1YkZ30KXwx
-----END PRIVATE KEY-----`;

async function tunnelFixture(t, payload, { first, trusted = true } = {}) {
  let wire = "";
  let tunnel, encrypted;
  let attempts = 0;
  const done = Promise.withResolvers();
  const http = require("node:http");
  const https = require("node:https");
  const tls = require("node:tls");
  const target = tls.createServer({ key, cert, ALPNProtocols: ["http/1.1"] }, socket => {
    assert.equal(socket.servername, "example.invalid");
    assert.equal(socket.alpnProtocol, "http/1.1");
    let sent = false;
    socket.on("error", () => {}); // The client deliberately aborts some responses.
    socket.on("data", chunk => {
      wire += chunk.toString();
      if (sent || !wire.includes("\r\n\r\n")) return;
      sent = true;
      done.resolve();
      for (const part of payload ?? []) socket.write(part);
    });
  });
  const proxy = http.createServer();
  const sockets = new Set();
  proxy.on("connect", (request, socket, head) => {
    assert.equal(request.url, "example.invalid:443");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(head.length, 0);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const mode = ++attempts === 1 ? first : undefined;
    if (mode === "denied") return socket.end("HTTP/1.1 407 Forbidden\r\n\r\n");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (mode === "stall") return socket.resume();
    if (mode === "reset") return socket.end();
    target.emit("connection", socket);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => proxy.close(resolve));
  });
  const { load } = harness(root, {
    "node:http": { request(options) {
      assert.equal(options.method, "CONNECT");
      assert.equal(options.agent, false);
      const req = http.request(options);
      req.once("connect", (_, socket) => { tunnel = socket; });
      return req;
    } },
    "node:https": { request(url, options, handler) {
      assert.equal(options.agent, false);
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.socket, tunnel);
      assert.equal(options.servername, "example.invalid");
      assert.deepEqual(options.ALPNProtocols, ["http/1.1"]);
      const req = https.request(url, { ...options, ca: trusted ? cert : [], lookup: forbidden }, handler);
      req.once("socket", socket => { encrypted = socket; });
      return req;
    } },
  });
  const { httpsRequestViaProxy } = load("./cli/https");
  return {
    start: (signal, form, timeoutMs = 2000) => httpsRequestViaProxy("https://example.invalid/path", {
      proxyUrl: "http://127.0.0.1:" + proxy.address().port, timeoutMs, signal, form,
    }),
    wire: () => wire, attempts: () => attempts, ready: done.promise,
    destroyed: () => encrypted.destroyed && tunnel.destroyed,
  };
}

test("agent:false keeps CONNECT and verified TLS on one loopback tunnel and parses split UTF-8", async t => {
  const data = Buffer.from("中文消息");
  const parts = [data.subarray(0, 2), data.subarray(2)];
  const frame = [Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")];
  for (const p of parts) frame.push(Buffer.from(p.length.toString(16) + "\r\n"), p, Buffer.from("\r\n"));
  frame.push(Buffer.from("0\r\n\r\n"));
  const fixture = await tunnelFixture(t, frame);
  const result = await fixture.start(new AbortController().signal, "mode=test");
  assert.deepEqual(result, { status: 200, body: "中文消息" });
  assert.match(fixture.wire(), /^POST \/path HTTP\/1\.1/);
  assert.equal(fixture.destroyed(), true);
});

test("abort and response limit destroy the TLS socket and reject incomplete responses", async t => {
  const fixture = await tunnelFixture(t);
  const controller = new AbortController();
  const request = fixture.start(controller.signal);
  await fixture.ready;
  assert.match(fixture.wire(), /^GET \/path HTTP\/1\.1/);
  controller.abort();
  await assert.rejects(request, /取消/);
  assert.ok(fixture.destroyed());
  const oversized = await tunnelFixture(t, [
    Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 1048577\r\n\r\n"),
    Buffer.alloc(1048577),
  ]);
  await assert.rejects(oversized.start(new AbortController().signal), /过大/);
  assert.ok(oversized.destroyed());
  assert.equal(oversized.attempts(), 1);
});

test("only GET retries a reset or stalled handshake over a fresh tunnel within the same deadline", async t => {
  const signal = new AbortController().signal;
  for (const first of ["reset", "stall"]) {
    const fixture = await tunnelFixture(t, ["HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"], { first });
    assert.deepEqual(await fixture.start(signal, undefined, 1000), { status: 200, body: "{}" });
    assert.equal(fixture.attempts(), 2);
    assert.ok(fixture.destroyed());
  }
  const post = await tunnelFixture(t, [], { first: "reset" });
  await assert.rejects(post.start(signal, "code=test"), /握手中断/);
  assert.equal(post.attempts(), 1);
  const denied = await tunnelFixture(t, [], { first: "denied" });
  await assert.rejects(denied.start(signal), /代理拒绝/);
  assert.equal(denied.attempts(), 1);
  const untrusted = await tunnelFixture(t, [], { trusted: false });
  await assert.rejects(untrusted.start(signal), /连接或响应异常/);
  assert.equal(untrusted.attempts(), 1);
});

test("direct HTTPS also disables pooling and never passes a tunnel", async () => {
  let direct;
  const { load } = harness(root, { "node:https": { request(_, options) { direct = options; throw Error("stop"); } } });
  await assert.rejects(load("./cli/https").httpsRequestViaProxy("https://example.invalid", {
    timeoutMs: 1000, signal: new AbortController().signal,
  }));
  assert.equal(direct.agent, false);
  assert.equal(direct.socket, undefined);
  assert.equal(direct.rejectUnauthorized, true);
});

test("Codex usage RPC honors provider HTTPS proxy precedence and returns validated usage bars", async t => {
  const { load, env } = harness(await sample(t), {
    "./https": { httpsRequestViaProxy: async (url, options) => {
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      assert.equal(options.proxyUrl, "http://127.0.0.1:7890");
      assert.equal(options.headers.Authorization, "Bearer sample");
      assert.equal(options.headers["ChatGPT-Account-Id"], "sample-id");
      assert.equal(options.timeoutMs, 8000);
      return { status: 200, body: JSON.stringify({ rate_limit: {
        primary_window: { used_percent: 41, limit_window_seconds: 18000 },
      } }) };
    } },
  });
  env.HTTPS_PROXY = "http://ignored.invalid";
  await mkdir(env.PASEO_HOME);
  await mkdir(env.CODEX_HOME);
  await writeFile(join(env.PASEO_HOME, "config.json"), JSON.stringify({ agents: { providers: {
    codex: { env: { https_proxy: "http://127.0.0.1:7890", HTTP_PROXY: "http://fallback.invalid" } },
  } } }));
  await writeFile(join(env.CODEX_HOME, "auth.json"), JSON.stringify({
    tokens: { access_token: "sample", account_id: "sample-id" },
  }));
  const life = new (load("./lifecycle").Lifecycle)();
  t.after(() => life.dispose());
  const { rpc, server } = handlers();
  load("./cli/usage").registerUsage(server, life);
  const { rows } = await rpc["get-cli-usage"]({ target: "codex", refresh: true });
  assert.equal(rows[0].status, "available");
  assert.equal(rows[0].summaryText, "5h 41%");
});

function child() {
  return Object.assign(new EventEmitter(), {
    pid: 100, exitCode: null, signalCode: null, kills: 0,
    kill(signal) { this.kills++; this.signalCode = signal; this.emit("exit", null, signal); this.emit("close", null); },
  });
}

test("dispose only signals still-owned child handles once, never a completed process or reused PID", async () => {
  const { load } = harness(root);
  const life = new (load("./lifecycle").Lifecycle)();
  const active = child(), done = child(), failed = child();
  life.ownChild(done);
  done.emit("exit", 0);
  life.ownChild(active);
  failed.pid = undefined;
  life.ownChild(failed);
  failed.emit("error", Error("spawn failed"));
  await Promise.all([life.dispose(), life.dispose()]);
  assert.equal(done.kills, 0);
  assert.equal(failed.kills, 0);
  assert.equal(active.kills, 1);
  assert.equal(life.tasks.size + life.timers.size, 0);
});

test("browser accepts explicit standard ports, rejects missing proxy and invalid credentials", async t => {
  const base = await sample(t);
  const { validateProxyUrl, CleanBrowserManager } = harness(base).load("./clean-browser");
  assert.equal(validateProxyUrl("http://host:80").port, 80);
  assert.equal(validateProxyUrl("https://host:443").port, 443);
  for (const invalid of ["", "socks5://host", "ftp://host:1000", "http://user:pass@host", "http://host:0"]) {
    assert.throws(() => validateProxyUrl(invalid));
  }
  const manager = new CleanBrowserManager();
  assert.equal((await manager.launch({ proxyUrl: "" })).ok, false);
  await manager.dispose();
});

test("browser sweep preserves unknown identity, live process, mismatched marker, links and non-UUID paths", async t => {
  const base = await sample(t);
  const sessions = join(base, "paseo-clean-sessions");
  await mkdir(sessions);
  const keep = ["ordinary", randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const dead = randomUUID();
  const target = join(base, "target");
  await mkdir(target);
  await symlink(target, join(sessions, keep[5]), process.platform === "win32" ? "junction" : "dir");
  for (const id of [...keep.slice(0, 5), dead]) {
    const path = join(sessions, id);
    await mkdir(path);
    const marker = { sessionId: id, pid: 42, createdAt: Date.now() };
    if (id === keep[1]) marker.pid = 1;
    if (id === keep[2]) marker.sessionId = "wrong";
    if (id === keep[3]) marker.createdAt = 0;
    if (id === keep[4]) marker.pid = 2;
    await writeFile(join(path, ".paseo-session.json"), JSON.stringify(marker));
  }
  const { load, fakeProcess } = harness(base);
  fakeProcess.kill = (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === 1) return true;
    throw Object.assign(Error(), { code: pid === 2 ? "EPERM" : "ESRCH" });
  };
  const manager = new (load("./clean-browser").CleanBrowserManager)();
  await Promise.all([...manager.life.tasks]);
  assert.deepEqual((await readdir(sessions)).sort(), [...keep].sort());
  assert.ok((await stat(target)).isDirectory());
  await manager.dispose();
});

test("browser registers exits immediately and aborts in-progress startup on unload", async t => {
  const base = await sample(t);
  const path = join(base, "Chromium", "Application");
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "chrome.exe"), "");
  const started = Promise.withResolvers();
  const active = child();
  const { load } = harness(base, {
    "node:child_process": { spawn(_, args, options) {
      assert.equal(options.shell, false);
      assert.ok(args.includes("--proxy-server=https://proxy.invalid:443"));
      started.resolve();
      return active;
    } },
    "node:net": { createConnection() {
      const socket = Object.assign(new EventEmitter(), { destroy() {} });
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    } },
  });
  const manager = new (load("./clean-browser").CleanBrowserManager)();
  const task = manager.launch({ proxyUrl: "https://proxy.invalid:443" });
  await started.promise;
  assert.ok(active.listenerCount("exit") > 0);
  await manager.dispose();
  assert.equal((await task).ok, false);
  assert.equal(active.kills, 1);
  assert.equal(manager.life.tasks.size + manager.life.timers.size, 0);
});

test("Node executes npm-cli.js without a shell and discovers the custom prefix beside a Windows shim", async t => {
  const base = await sample(t);
  const vendor = join(base, "Program Files (sample) & CLI");
  const shim = join(vendor, "codex.cmd");
  const prefix = join(vendor, "cli");
  const script = join(prefix, "node_modules", "@openai", "codex", "bin", "codex.js");
  const cache = join(vendor, "npm-cache");
  const npm = join(base, "bin", "node_modules", "npm", "bin", "npm-cli.js");
  for (const file of [script, shim, npm]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "");
  }
  await mkdir(cache);
  const { load, fakeProcess } = harness(base, {
    "node:child_process": { spawn(executable, args, options) {
      assert.equal(executable, fakeProcess.execPath);
      assert.deepEqual(args, [npm, "install", "-g", "@openai/codex@latest"]);
      assert.equal(options.shell, false);
      assert.equal(options.env.NPM_CONFIG_PREFIX, prefix);
      assert.equal(options.env.NPM_CONFIG_CACHE, cache);
    } },
  });
  const { providerCommand, npmCommand, launch } = load("./cli/runtime");
  const env = {};
  const command = await npmCommand(env, true, shim);
  launch(command, env);
  await assert.rejects(npmCommand({ NPM_CONFIG_PREFIX: "relative" }, true, shim), /绝对路径/);
  if (process.platform === "win32") {
    assert.deepEqual(await providerCommand(shim, ["--version"], env), {
      executable: fakeProcess.execPath, args: [script, "--version"],
    });
  }
});

test("version probes run concurrently and ignore a plausible version from a failed command", async t => {
  const base = await sample(t);
  const { deps, load } = harness(base);
  const { rpc, server } = handlers();
  const runtime = load("./cli/runtime");
  const active = [];
  const ready = Promise.withResolvers();
  deps["./runtime"] = {
    ...runtime, loadProviderConfig: async target => ({ commandPath: target, env: {} }),
    providerCommand: async name => name, npmCommand: async () => "npm",
    runCommand: async (_, command) => {
      const name = await command;
      active.push(name);
      if (active.length === 3) ready.resolve();
      await ready.promise;
      return { code: name === "npm" ? 1 : 0, stdout: "v1.2.3", stderr: "" };
    },
  };
  const life = new (load("./lifecycle").Lifecycle)();
  load("./cli/update").registerUpdates(server, life, new runtime.Operations());
  const { items } = await rpc["check-cli-versions"]({});
  assert.deepEqual(active.sort(), ["antigravity", "codex", "npm"]);
  assert.equal(items[0].currentVersion, "1.2.3");
  assert.equal(items[0].latestVersion, null);
  assert.equal(items[0].hasUpdate, null);
  await assert.rejects(rpc["poll-cli-update"]({ jobId: "expired" }), /过期/);
  await life.dispose();
});

test("Antigravity forwards exactly one verified line, redacts progress and releases the child on exit", async t => {
  const { load, deps } = harness(await sample(t));
  const runtime = load("./cli/runtime");
  const active = child();
  const sent = [];
  active.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write(value, callback) { sent.push(value); queueMicrotask(callback); },
  });
  active.stdout = new EventEmitter();
  active.stderr = new EventEmitter();
  deps["./runtime"] = {
    ...runtime,
    providerCommand: async (name, args) => {
      assert.equal(name, "agy");
      assert.deepEqual(args, ["login", "--no-browser"]);
      return { executable: name, args };
    },
    launch(_command, env, interactive) {
      assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
      assert.equal(interactive, true);
      queueMicrotask(() => {
        active.stderr.emit("data", Buffer.from("private-value\nhttps://example."));
        active.stderr.emit("data", Buffer.from("invalid/oauth\nPlease enter code:"));
      });
      return active;
    },
  };
  const { server, rpc } = handlers();
  const life = new (load("./lifecycle").Lifecycle)();
  load("./cli/auth").registerAuth(server, life, new runtime.Operations(), () => {});
  const session = await rpc["start-cli-login"]({ target: "antigravity" });
  assert.equal(session.url, "https://example.invalid/oauth");
  assert.doesNotMatch(session.output, /private-value/);
  const submit = code => rpc["submit-cli-login-code"]({ sessionId: session.sessionId, code, mode: "raw" });
  assert.equal((await submit("bad\r\n")).ok, false);
  assert.equal((await submit("good")).ok, true);
  assert.equal((await submit("again")).ok, false);
  assert.deepEqual(sent, ["good" + require("node:os").EOL]);
  active.emit("exit", 0);
  active.emit("close", 0);
  const terminal = await rpc["poll-cli-login"](session);
  assert.equal(terminal.status, "succeeded");
  assert.equal(terminal.url, null);
  await life.dispose();
  assert.equal(active.kills, 0);
});

test("invalid reset grants stop before any logout or login cancellation", async t => {
  const { rpc, life } = loginFixture(await sample(t), forbidden);
  const login = await rpc["start-cli-login"]({ target: "codex" });
  await assert.rejects(rpc["logout-cli"]({ target: "codex" }), /确认无效/);
  assert.equal((await rpc["poll-cli-login"](login)).status, "pending");
  await assert.rejects(rpc["poll-cli-login"]({ sessionId: "unknown" }), /过期/);
  await life.dispose();
});

test("Codex reset rejects incomplete or repeated workspace cursors, ambiguous custom roots and new files after logout", async t => {
  const base = await sample(t);
  const { load, deps, env } = harness(base);
  const home = env.CODEX_HOME = join(base, "custom");
  await mkdir(join(home, "sessions"), {recursive: true});
  await writeFile(join(home, "config.toml"), "retain");
  let pageInfo = { hasMore: true, nextCursor: null };
  deps["../host-client"] = { withHostClient: async (_, fn) => fn({
    listProjects: async () => ({ projects: [] }),
    fetchWorkspaces: async () => ({ entries: [], pageInfo }),
  }) };
  deps["./runtime"] = {
    ...load("./cli/runtime"),
    providerCommand: async () => ({ executable: "test-only", args: ["logout"] }),
    runCommand: async () => {
      await writeFile(join(home, "unconfirmed.txt"), "retain");
      return { code: 0 };
    },
  };
  const life = new (load("./lifecycle").Lifecycle)();
  const reset = new (load("./cli/reset").CodexReset)();
  const prepare = () => reset.prepare({}, "self", life.signal);
  await assert.rejects(prepare(), /分页/);
  pageInfo.nextCursor = "same";
  await assert.rejects(prepare(), /分页/);
  pageInfo = { hasMore: false, nextCursor: null };
  await assert.rejects(prepare(), /专用目录/);
  await writeFile(join(home, "auth.json"), '{"tokens":{"access_token":"sample"}}');
  const before = reset.consume(await prepare());
  await writeFile(join(home, "new-entry"), "retain");
  await assert.rejects(reset.perform({}, before, life), /目录已变化/);
  assert.equal(await readFile(join(home, "new-entry"), "utf8"), "retain");
  const current = reset.consume(await prepare());
  const result = await reset.perform({}, current, life);
  assert.equal(result.ok, false);
  assert.match(result.error, /新增/);
  assert.deepEqual((await readdir(home)).sort(), ["config.toml", "unconfirmed.txt"]);
  await life.dispose();
});

test("Codex reset tolerates dynamic sqlite/lock churn, null internal workspace dirs and reports busy sqlite files", async t => {
  const base = await sample(t);
  const { load, deps, env } = harness(base);
  const home = env.CODEX_HOME;
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "config.toml"), "retain");
  await writeFile(join(home, "auth.json"), '{"tokens":{"access_token":"sample"}}');
  await writeFile(join(home, "logs_2.sqlite"), "busy-db");
  deps["../host-client"] = { withHostClient: async (_, fn) => fn({
    listProjects: async () => ({ projects: [{ projectRootPath: null }] }),
    fetchWorkspaces: async () => ({
      entries: [{ workspaceDirectory: null }, { workspaceDirectory: "" }],
      pageInfo: { hasMore: false, nextCursor: null },
    }),
  }) };
  deps["./runtime"] = {
    ...load("./cli/runtime"),
    providerCommand: async () => ({ executable: "codex-test", args: ["logout"] }),
    runCommand: async () => {
      await writeFile(join(home, "auth.json.lock"), "");
      return { code: 0 };
    },
  };
  const fsPromises = await import("node:fs/promises");
  deps["node:fs/promises"] = {
    ...fsPromises,
    rm: async (targetPath, options) => {
      if (String(targetPath).endsWith("logs_2.sqlite")) {
        const err = new Error("EBUSY");
        err.code = "EBUSY";
        throw err;
      }
      return fsPromises.rm(targetPath, options);
    },
  };
  const life = new (load("./lifecycle").Lifecycle)();
  const reset = new (load("./cli/reset").CodexReset)();
  const grant = reset.consume(await reset.prepare({}, "self", life.signal));
  // Simulate live sqlite-wal churn between prepare and confirm.
  await writeFile(join(home, "logs_2.sqlite-wal"), "wal");
  const result = await reset.perform({}, grant, life);
  assert.equal(result.ok, true);
  assert.match(result.output, /已跳过.*logs_2\.sqlite/);
  assert.deepEqual((await readdir(home)).sort(), ["config.toml", "logs_2.sqlite"]);
  // A follow-up residual cleanup when only config.toml + logs_2.sqlite remain must still pass preflight.
  const followUp = await reset.prepare({}, "self", life.signal);
  assert.equal(followUp.codexHome, home);
  await life.dispose();
});
