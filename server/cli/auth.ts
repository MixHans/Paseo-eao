import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { EOL } from "node:os";
import {
  cancelCliLogin, getCliAuthStatus, logoutCli, pollCliLogin, startCliLogin, submitCliLoginCode,
  type CliAuthItem, type CliLoginSession, type CliTarget,
} from "../../shared/cli";
import { assertActive, type Lifecycle } from "../lifecycle";
import { createOAuth, exchangeOAuth, listenCallback, parseAuthorization, parseCallback, respond } from "./oauth";
import { CodexReset } from "./reset";
import { launch, loadProviderConfig, providerCommand, runCommand, stripAnsi, type Operations } from "./runtime";

type Invalidate = (target: CliTarget) => void;
type Authorization = ReturnType<typeof parseAuthorization>;
const invalid = { ok: false, error: "登录已结束、正在处理或授权输入无效，请检查后重试。" };

export function validStdinCode(code: string) {
  return code.length <= 4096 && !!code.trim() && !/[\x00-\x1f\x7f]/.test(code);
}

async function checkSingleAuth(life: Lifecycle, target: CliTarget): Promise<CliAuthItem> {
  const codex = target === "codex";
  const label = codex ? "Codex CLI" : "Antigravity CLI";
  try {
    const { commandPath, env } = await loadProviderConfig(target);
    const args = codex ? ["login", "status"] : ["login", "--status"];
    const res = await runCommand(life, providerCommand(commandPath, args, env), env);
    const loggedIn = res.code === 0 && !/not logged in|not signed in/i.test(res.stdout + res.stderr);
    return { target, label, loggedIn, detail: loggedIn ? "已登录" : "未登录" };
  } catch { return { target, label, loggedIn: false, detail: "登录状态未知", error: "请检查 CLI 配置。" }; }
}

class Login {
  private phase: "starting" | "pending" | "exchanging" | "terminal" = "starting";
  private readonly controller = new AbortController();
  private readonly stopTimer: () => void;
  private readonly release: () => void;
  private pkce?: ReturnType<typeof createOAuth>;
  private listener?: ReturnType<typeof listenCallback>;
  private child?: ChildProcess;
  private readonly info: CliLoginSession;

  constructor(
    private readonly target: CliTarget,
    private readonly life: Lifecycle,
    private readonly sessions: Map<string, Login>,
    private readonly invalidate: Invalidate,
    private readonly operations: Operations,
  ) {
    assertActive(life.signal);
    this.release = operations.begin(target, "login", () => this.cancel());
    this.info = {
      target, sessionId: randomUUID(), mode: "auth-code", status: "pending",
      url: null, userCode: null, output: "正在获取登录链接…",
    };
    sessions.set(this.info.sessionId, this);
    this.stopTimer = life.later(600_000, () => this.finish("failed", "登录已超时，请重新获取链接。", true));
  }

  snapshot() { return { ...this.info }; }
  private current() {
    return !this.life.disposed && this.phase !== "terminal" &&
      !this.controller.signal.aborted && this.sessions.get(this.info.sessionId) === this;
  }

  private finish(status: "succeeded" | "failed" | "cancelled", error?: string, force = false) {
    if (this.phase === "terminal") return;
    this.phase = "terminal";
    this.info.status = status;
    this.info.url = this.info.userCode = null;
    this.info.output = status === "succeeded" ? "授权成功。" : status === "cancelled" ? "已取消登录。" : "";
    this.info.error = error;
    this.pkce = undefined;
    this.stopTimer();
    this.controller.abort();
    this.listener?.close(force);
    this.listener = undefined;
    this.child = undefined;
    if (status === "succeeded") this.invalidate(this.target);
    this.release();
    if (!this.life.disposed) this.life.later(120_000, () => this.sessions.delete(this.info.sessionId));
  }

  cancel() {
    if (this.phase === "terminal") return false;
    this.finish("cancelled", undefined, true);
    return true;
  }

  private async authorize(input: Authorization, res?: ServerResponse) {
    if (!this.current() || this.phase !== "pending" || !this.pkce || !input) {
      if (res) respond(res, false);
      return invalid;
    }
    this.phase = "exchanging";
    this.info.url = null;
    this.info.output = "正在完成授权…";
    const isCurrent = () => this.current() && this.phase === "exchanging";
    let ok = false;
    if ("code" in input) {
      try { ok = await exchangeOAuth(this.pkce, input.code, this.controller.signal, isCurrent); }
      catch { /* Never expose the authorization response, request or raw network errors. */ }
    }
    if (!isCurrent()) return invalid;
    const error = ok ? undefined : "denied" in input ? "授权被拒绝。" : "授权换票或凭据保存失败，请重新登录。";
    if (res && !res.destroyed) respond(res, ok);
    this.finish(ok ? "succeeded" : "failed", error);
    return { ok, error };
  }

  async start() {
    try {
      await this.operations.awaitLoginExit(this.target, this.life);
      if (!this.current()) return this.snapshot();
      const { commandPath, env } = await loadProviderConfig(this.target);
      if (!this.current()) return this.snapshot();
      if (this.target === "codex") {
        this.pkce = createOAuth(env);
        this.info.url = this.pkce.url;
        this.phase = "pending";
        this.listener = listenCallback(this.life, (req, res) => {
          const input = this.pkce ? parseCallback(req, this.pkce.state) : null;
          this.life.track(this.authorize(input, res));
        });
        const ready = await this.listener.ready;
        if (this.current() && this.phase === "pending") this.info.output = ready
          ? "已启动本地 1455 回调。异机授权可手动提交完整回调 URL。"
          : "本地 1455 端口不可用，请检查端口占用或手动提交完整回调 URL。";
      } else {
        const spec = await providerCommand(commandPath, ["login", "--no-browser"], env);
        if (!this.current()) return this.snapshot();
        const child = launch(spec, env, true);
        this.child = child;
        this.phase = "pending";
        this.operations.trackLoginChild(this.target, this.life.ownChild(child, this.controller.signal));
        const onError = () => {
          this.child = undefined;
          this.finish("failed", "登录进程启动或写入失败。");
        };
        child.on("error", onError);
        child.stdin?.on("error", onError);
        child.once("exit", () => { this.child = undefined; });
        child.once("close", code => {
          this.child = undefined;
          if (!this.current()) return;
          if (code === 0) this.finish("succeeded");
          else this.finish("failed", "登录进程未成功完成。");
        });
        let ready!: () => void;
        const started = new Promise<void>(resolve => {
          const stop = this.life.later(8_000, () => ready());
          ready = () => {
            stop();
            this.controller.signal.removeEventListener("abort", ready);
            resolve();
          };
          this.controller.signal.addEventListener("abort", ready, { once: true });
        });
        // Retain only a bounded partial line. Raw CLI stdout/stderr never enters RPC results.
        for (const stream of [child.stdout, child.stderr]) {
          let partial = "";
          stream?.on("data", (chunk: Buffer) => {
            if (!this.current() || this.phase !== "pending") return;
            const line = partial + stripAnsi(chunk.toString("utf8"));
            const url = line.match(/https:\/\/[^\s"'<>]+/i)?.[0];
            if (url && url.length <= 8192) {
              this.info.url = url;
              this.info.output = "请打开链接并提交授权码。";
              if (line.indexOf(url) + url.length < line.length) ready();
            }
            partial = line.slice(Math.max(line.lastIndexOf("\n") + 1, line.length - 8192));
          });
          stream?.once("close", () => { partial = ""; });
        }
        await started;
      }
    } catch { this.finish("failed", "无法启动登录，请检查 CLI 配置。", true); }
    return this.snapshot();
  }

  async submit(value: string, mode?: "url" | "raw") {
    if (!this.current() || this.phase !== "pending") return invalid;
    if (this.pkce) return this.authorize(parseAuthorization(value, this.pkce.state, mode === "raw"));
    const stdin = this.child?.stdin;
    if (mode === "url" || !validStdinCode(value) || !stdin?.writable || stdin.destroyed) return invalid;
    this.phase = "exchanging";
    this.info.url = null;
    this.info.output = "授权码已提交，正在等待登录结果。";
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new Error("登录已结束。"));
        this.controller.signal.addEventListener("abort", abort, { once: true });
        stdin.write(value.trim() + EOL, err => {
          this.controller.signal.removeEventListener("abort", abort);
          if (err) reject(err); else resolve();
        });
      });
      return this.current() || this.info.status === "succeeded" ? { ok: true } : invalid;
    } catch {
      if (this.info.status === "succeeded") return { ok: true };
      this.finish("failed", "授权码写入失败。");
      return { ok: false, error: "授权码写入失败。" };
    }
  }
}

export function registerAuth(server: PluginServerContext, life: Lifecycle, operations: Operations, invalidate: Invalidate) {
  const sessions = new Map<string, Login>();
  const reset = new CodexReset();
  function session(id: string) {
    const login = sessions.get(id);
    if (!login) throw new Error("登录会话不存在或已过期");
    return login;
  }
  life.signal.addEventListener("abort", () => {
    for (const login of sessions.values()) login.cancel();
    sessions.clear();
  }, { once: true });

  server.handle(getCliAuthStatus, (input, context) => life.track((async () => {
    assertActive(life.signal);
    if (input.prepareCodexReset) {
      const grant = await reset.prepare(context, input.hostId, life.signal);
      return { ...grant, items: [], defaultWorkspaceId: null };
    }
    async function browserWorkspace() {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        assertActive(life.signal);
        const page = await context.paseo.workspaces.list({ page: { limit: 50, cursor } });
        const workspace = page.entries.find(w => !w.background && !w.archivingAt && !w.internal);
        if (workspace) return workspace.id;
        cursor = page.pageInfo.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) return null;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return null;
    }
    const [items, defaultWorkspaceId] = await Promise.all([
      Promise.all([checkSingleAuth(life, "codex"), checkSingleAuth(life, "antigravity")]),
      browserWorkspace().catch(() => null),
    ]);
    return { items, defaultWorkspaceId };
  })()));
  server.handle(startCliLogin, ({ target }) => {
    const login = new Login(target, life, sessions, invalidate, operations);
    return life.track(login.start());
  });
  server.handle(pollCliLogin, ({ sessionId }) => session(sessionId).snapshot());
  server.handle(cancelCliLogin, ({ sessionId }) => ({ ok: session(sessionId).cancel() }));
  server.handle(submitCliLoginCode, ({ sessionId, code, mode }) => life.track(session(sessionId).submit(code, mode)));

  server.handle(logoutCli, (input, context) => life.track((async () => {
    assertActive(life.signal);
    const grant = input.target === "codex" ? reset.consume(input) : null;
    const release = operations.begin(input.target, "logout");
    try {
      await operations.awaitLoginExit(input.target, life);
      if (grant) return await reset.perform(context, grant, life);
      const { commandPath, env } = await loadProviderConfig(input.target);
      const result = await runCommand(life, providerCommand(commandPath, ["logout"], env), env);
      return result.code === 0 ? { ok: true, output: "已退出登录。" }
        : { ok: false, output: "", error: "退出登录失败，请检查 CLI 状态。" };
    } catch {
      return { ok: false, output: "", error: "操作未完成，请检查主机、目录与 CLI 配置后重新确认。" };
    } finally { invalidate(input.target); release(); }
  })()));
}
