import { spawn } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as net from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { assertActive, Lifecycle } from "./lifecycle";

const SESSIONS_ROOT_NAME = "paseo-clean-sessions";
const SESSION_META_FILE = ".paseo-session.json";
const PROXY_CHECK_TIMEOUT_MS = 1_500;
const SPAWN_SETTLE_MS = 300;
const MAX_URL_LENGTH = 4096;

export interface CleanBrowserFingerprint {
  seedHex: string;
  screenWidth: number;
  screenHeight: number;
  windowWidth: number;
  windowHeight: number;
  hardwareConcurrency: number;
  deviceMemory: number;
  webglVendor: string;
  webglRenderer: string;
  gpuShortName: string;
  language: string;
  languages: string[];
  summary: string;
}

const SCREEN_PROFILES: ReadonlyArray<readonly [number, number]> = [
  [1920, 1080],
  [1600, 900],
  [1536, 864],
  [1440, 900],
  [1366, 768],
  [1280, 800],
];

const CPU_CORES = [4, 6, 8, 12, 16] as const;
const DEVICE_MEMORIES = [4, 8] as const;

const GPU_PROFILES: ReadonlyArray<{
  vendor: string;
  renderer: string;
  shortName: string;
}> = [
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RTX 3060",
  },
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RTX 4060",
  },
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RTX 4070",
  },
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "GTX 1660S",
  },
  {
    vendor: "Google Inc. (AMD)",
    renderer: "ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RX 6600",
  },
  {
    vendor: "Google Inc. (Intel)",
    renderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "Iris Xe",
  },
];

function pick<T>(items: readonly T[]): T {
  return items[randomInt(0, items.length)];
}

export function generateFreshFingerprint(): CleanBrowserFingerprint {
  const seedHex = randomBytes(16).toString("hex");
  const [screenWidth, screenHeight] = pick(SCREEN_PROFILES);
  const windowWidth = Math.max(960, screenWidth - randomInt(70, 170));
  const windowHeight = Math.max(640, screenHeight - randomInt(60, 130));
  const hardwareConcurrency = pick(CPU_CORES);
  const deviceMemory = pick(DEVICE_MEMORIES);
  const gpu = pick(GPU_PROFILES);
  const language = "en-US";
  const languages = ["en-US", "en"];

  return {
    seedHex,
    screenWidth,
    screenHeight,
    windowWidth,
    windowHeight,
    hardwareConcurrency,
    deviceMemory,
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    gpuShortName: gpu.shortName,
    language,
    languages,
    summary: `${screenWidth}×${screenHeight} · ${hardwareConcurrency}核 · ${deviceMemory}GB · ${gpu.shortName} · ${language}`,
  };
}

function buildFingerprintInjectScript(fp: CleanBrowserFingerprint): string {
  const cfg = JSON.stringify({
    seedHex: fp.seedHex,
    screenWidth: fp.screenWidth,
    screenHeight: fp.screenHeight,
    hardwareConcurrency: fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    webglVendor: fp.webglVendor,
    webglRenderer: fp.webglRenderer,
    language: fp.language,
    languages: fp.languages,
  });

  return `(() => {
  if (window.__paseoCleanFpApplied) return;
  try {
    Object.defineProperty(window, "__paseoCleanFpApplied", { value: true, enumerable: false });
  } catch {
    return;
  }

  const CFG = ${cfg};

  function xmur3(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return () => {
      h = Math.imul(h ^ (h >>> 16), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      return (h ^= h >>> 16) >>> 0;
    };
  }
  const seedFn = xmur3(CFG.seedHex);
  const sessionSalt = seedFn();
  const rectJitterX = ((seedFn() % 2001) - 1000) * 1e-7;
  const rectJitterY = ((seedFn() % 2001) - 1000) * 1e-7;

  function defineGetter(target, prop, value) {
    try {
      Object.defineProperty(target, prop, {
        get() { return value; },
        configurable: true,
        enumerable: true,
      });
    } catch {}
  }

  // 1. Navigator hardware & locale properties
  const navProto = Object.getPrototypeOf(navigator) || Navigator.prototype;
  defineGetter(navProto, "hardwareConcurrency", CFG.hardwareConcurrency);
  defineGetter(navProto, "deviceMemory", CFG.deviceMemory);
  defineGetter(navProto, "language", CFG.language);
  defineGetter(navProto, "languages", Object.freeze(CFG.languages.slice()));

  // 2. Screen dimensions (coherent desktop profile)
  const scrProto = Object.getPrototypeOf(screen) || Screen.prototype;
  defineGetter(scrProto, "width", CFG.screenWidth);
  defineGetter(scrProto, "height", CFG.screenHeight);
  defineGetter(scrProto, "availWidth", CFG.screenWidth);
  defineGetter(scrProto, "availHeight", Math.max(600, CFG.screenHeight - 40));
  defineGetter(scrProto, "colorDepth", 24);
  defineGetter(scrProto, "pixelDepth", 24);

  // 3. Canvas 2D deterministic subtle pixel noise (never initializes 2d context on WebGL/blank canvases)
  function applyCanvasNoise(imageData) {
    if (!imageData || !(imageData.data instanceof Uint8ClampedArray)) return;
    const data = imageData.data;
    const len = data.length;
    if (len < 16) return;
    const step = Math.max(4, Math.floor(len / 64) * 4);
    for (let i = 0; i < len; i += step) {
      if (data[i + 3] === 0) continue;
      const delta = ((sessionSalt + i) & 1) === 0 ? 1 : -1;
      const channel = (i >> 2) % 3;
      const v = data[i + channel];
      data[i + channel] = v === 0 ? 1 : v === 255 ? 254 : v + delta;
    }
  }

  try {
    const twoDCanvases = new WeakSet();
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      value: function getContext(type) {
        const ctx = origGetContext.apply(this, arguments);
        if (ctx && String(type).toLowerCase() === "2d") {
          twoDCanvases.add(this);
        }
        return ctx;
      },
      writable: true,
      configurable: true,
    });

    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    Object.defineProperty(CanvasRenderingContext2D.prototype, "getImageData", {
      value: function getImageData() {
        const res = origGetImageData.apply(this, arguments);
        try { applyCanvasNoise(res); } catch {}
        return res;
      },
      writable: true,
      configurable: true,
    });

    const cloneNoisy2DCanvas = (canvas) => {
      if (!twoDCanvases.has(canvas)) return null;
      const w = canvas.width;
      const h = canvas.height;
      if (!w || !h || w > 4096 || h > 4096) return null;
      const copy = document.createElement("canvas");
      copy.width = w;
      copy.height = h;
      const cctx = origGetContext.call(copy, "2d");
      if (!cctx) return null;
      cctx.drawImage(canvas, 0, 0);
      const img = origGetImageData.call(cctx, 0, 0, w, h);
      applyCanvasNoise(img);
      cctx.putImageData(img, 0, 0);
      return copy;
    };

    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
      value: function toDataURL() {
        try {
          const copy = cloneNoisy2DCanvas(this);
          if (copy) return origToDataURL.apply(copy, arguments);
        } catch {}
        return origToDataURL.apply(this, arguments);
      },
      writable: true,
      configurable: true,
    });

    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    Object.defineProperty(HTMLCanvasElement.prototype, "toBlob", {
      value: function toBlob() {
        try {
          const copy = cloneNoisy2DCanvas(this);
          if (copy) return origToBlob.apply(copy, arguments);
        } catch {}
        return origToBlob.apply(this, arguments);
      },
      writable: true,
      configurable: true,
    });
  } catch {}

  // 4. WebGL / WebGL2 vendor & renderer strings (read-only metadata only, no pixel buffer mutation)
  function patchWebGL(Ctor) {
    if (!Ctor || !Ctor.prototype) return;
    try {
      const origGetParameter = Ctor.prototype.getParameter;
      Object.defineProperty(Ctor.prototype, "getParameter", {
        value: function getParameter(param) {
          if (param === 37445) return CFG.webglVendor;
          if (param === 37446) return CFG.webglRenderer;
          return origGetParameter.apply(this, arguments);
        },
        writable: true,
        configurable: true,
      });
    } catch {}
  }
  patchWebGL(window.WebGLRenderingContext);
  patchWebGL(window.WebGL2RenderingContext);

  // 5. ClientRects consistent subtle deterministic sub-pixel jitter
  try {
    const jitterRect = (r) => {
      if (!r || (r.width === 0 && r.height === 0)) return r;
      return new DOMRect(r.x + rectJitterX, r.y + rectJitterY, r.width, r.height);
    };
    const origGetRect = Element.prototype.getBoundingClientRect;
    Object.defineProperty(Element.prototype, "getBoundingClientRect", {
      value: function getBoundingClientRect() {
        return jitterRect(origGetRect.call(this));
      },
      writable: true,
      configurable: true,
    });

    const origGetClientRects = Element.prototype.getClientRects;
    Object.defineProperty(Element.prototype, "getClientRects", {
      value: function getClientRects() {
        const list = origGetClientRects.call(this);
        if (!list || list.length === 0) return list;
        const arr = [];
        for (let i = 0; i < list.length; i++) {
          arr.push(jitterRect(list[i]));
        }
        arr.item = (idx) => arr[idx] ?? null;
        return arr;
      },
      writable: true,
      configurable: true,
    });
  } catch {}
})();
`;
}

export function findChromiumBrowser(): {
  path: string;
  name: string;
  supportsLoadExtension: boolean;
} | null {
  const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const candidates = [
    {
      path: join(localApp, "Chromium", "Application", "chrome.exe"),
      name: "Chromium",
      supportsLoadExtension: true,
    },
    {
      path: join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      name: "Edge",
      supportsLoadExtension: true,
    },
    {
      path: join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      name: "Edge",
      supportsLoadExtension: true,
    },
    {
      path: join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      name: "Chrome",
      supportsLoadExtension: false,
    },
    {
      path: join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      name: "Chrome",
      supportsLoadExtension: false,
    },
    {
      path: join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
      name: "Chrome",
      supportsLoadExtension: false,
    },
  ];
  for (const c of candidates) {
    try {
      if (isAbsolute(c.path) && lstatSync(c.path).isFile() && !relative(c.path, realpathSync(c.path))) return c;
    } catch { /* Try the next known installation. */ }
  }
  return null;
}

export interface ValidatedProxy {
  canonicalUrl: string;
  host: string;
  port: number;
  protocol: "http:" | "https:" | "socks5:";
}

export function validateProxyUrl(raw: string): ValidatedProxy {
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:https?|socks5):\/\/(?:\[[\da-f:]+\]|[\w.-]+)(?::\d+)?\/?$/i.test(trimmed)) {
    throw new Error("代理地址包含非法字符。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("代理地址格式无效。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "socks5:") {
    throw new Error("代理仅支持 http://、https://、socks5:// 协议。");
  }
  if (parsed.username || parsed.password) {
    throw new Error("为避免凭据泄露，不支持在代理地址中内嵌用户名或密码。");
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("代理地址不能包含路径、查询参数或锚点。");
  }
  const portNum = Number(parsed.port || (parsed.protocol === "http:" ? 80 : parsed.protocol === "https:" ? 443 : 0));
  if (!parsed.hostname || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("代理地址必须包含有效的主机与端口。");
  }
  const canonicalUrl = `${parsed.protocol}//${parsed.hostname}:${portNum}`;
  return {
    canonicalUrl,
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port: portNum,
    protocol: parsed.protocol,
  };
}

export function validateLaunchUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "about:blank";
  if (trimmed.length > MAX_URL_LENGTH || /[\r\n\0]/.test(trimmed)) {
    throw new Error("链接过长或包含非法控制字符。");
  }
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("无效的链接地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅支持 http/https 链接。");
  }
  if (parsed.username || parsed.password) {
    throw new Error("不支持在网址中内嵌用户名或密码。");
  }
  return parsed.toString();
}

function checkProxyReachable(host: string, port: number, life: Lifecycle): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const stop = () => done(false);
    const cancel = life.later(PROXY_CHECK_TIMEOUT_MS, stop);
    function done(ok: boolean) {
      cancel();
      life.signal.removeEventListener("abort", stop);
      socket.destroy();
      resolve(ok);
    }
    life.signal.addEventListener("abort", stop, { once: true });
    socket.once("connect", () => done(true));
    socket.once("error", stop);
  });
}

const sessionName = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

async function ownedDir(path: string) {
  const info = await lstat(path, { bigint: true });
  const uid = process.getuid?.();
  if (!isAbsolute(path) || !info.isDirectory() || info.isSymbolicLink() ||
      (uid !== undefined && info.uid !== BigInt(uid)) || relative(path, await realpath(path))) {
    throw new Error("临时目录归属不明或包含链接。");
  }
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

function confirmedDead(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH"; }
}

interface Marker { pid: number; createdAt: number; sessionId: string }

async function readMarker(directory: string, name: string) {
  const file = join(directory, SESSION_META_FILE);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 || stat.nlink !== 1) return null;
  const meta = JSON.parse(await readFile(file, "utf8")) as Marker;
  if (meta?.sessionId !== name || !Number.isSafeInteger(meta.pid) || meta.pid < 1 || meta.pid > 0x7fffffff ||
      !Number.isSafeInteger(meta.createdAt) || meta.createdAt < 1 || meta.createdAt > Date.now()) return null;
  return meta;
}

async function removeSession(root: string, name: string, life: Lifecycle, expected?: Marker) {
  if (life.disposed || !sessionName.test(name)) return;
  const rootId = await ownedDir(root);
  const path = join(root, name);
  const id = await ownedDir(path);
  const marker = await readMarker(path, name);
  if (!marker || (expected && (marker.createdAt !== expected.createdAt || marker.pid !== expected.pid))) return;
  if (rootId !== await ownedDir(root) || id !== await ownedDir(path) || life.disposed || !confirmedDead(marker.pid)) return;
  await rm(path, { recursive: true, force: false });
}

type LaunchResult = {
  ok: boolean; browserName?: string; proxyUrl?: string; fingerprintSummary?: string; error?: string;
};

export class CleanBrowserManager {
  private readonly sessionsRoot = join(tmpdir(), SESSIONS_ROOT_NAME);
  private readonly life = new Lifecycle();

  constructor() {
    this.life.track(this.sweepDeadSessionDirs());
  }

  private async sweepDeadSessionDirs() {
    try {
      await ownedDir(this.sessionsRoot);
      for (const name of await readdir(this.sessionsRoot)) {
        if (this.life.disposed) return;
        // Malformed, unknown and still-active profiles are left untouched.
        await removeSession(this.sessionsRoot, name, this.life).catch(() => {});
      }
    } catch { /* No trusted sessions directory. */ }
  }

  private scheduleCleanup(marker: Marker, attempt = 1) {
    if (this.life.disposed || attempt > 5) return;
    this.life.later(1000 * attempt, () => {
      this.life.track(removeSession(this.sessionsRoot, marker.sessionId, this.life, marker)
        .catch(() => this.scheduleCleanup(marker, attempt + 1)));
    });
  }

  launch(options: { url?: string; proxyUrl: string }): Promise<LaunchResult> {
    return this.life.track(this.start(options).catch(() => ({
      ok: false, error: this.life.disposed ? "插件已卸载。" : "无法安全启动浏览器。",
    })));
  }

  private async start(options: { url?: string; proxyUrl: string }): Promise<LaunchResult> {
    const check = () => assertActive(this.life.signal);
    check();
    let targetUrl: string;
    let proxy: ValidatedProxy;
    try {
      targetUrl = validateLaunchUrl(options.url);
      proxy = validateProxyUrl(options.proxyUrl);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "代理或网址无效。" };
    }
    const browser = findChromiumBrowser();
    if (!browser) {
      return {
        ok: false,
        error: "未在本机找到 Chromium / Edge / Chrome 浏览器，请先安装或手动复制链接打开。",
      };
    }
    if (!browser.supportsLoadExtension) {
      return {
        ok: false,
        error: `检测到 ${browser.name}（新版本已移除 --load-extension），请安装 Chromium 以启用独立指纹隔离。`,
      };
    }

    const reachable = await checkProxyReachable(proxy.host, proxy.port, this.life);
    assertActive(this.life.signal);
    if (!reachable) {
      return {
        ok: false,
        error: `代理 ${proxy.canonicalUrl} 当前不可达，请先启动代理后再打开纯净浏览器（已拒绝直连）。`,
      };
    }

    const fp = generateFreshFingerprint();
    const sessionId = randomUUID();
    const baseDir = join(this.sessionsRoot, sessionId);
    const profileDir = join(baseDir, "profile");
    const extDir = join(baseDir, "ext");
    if (extDir.includes(",")) {
      return {
        ok: false,
        error: "临时目录路径包含逗号，无法安全加载指纹隔离扩展。",
      };
    }

    const controller = new AbortController();
    try {
      await mkdir(this.sessionsRoot, { recursive: true, mode: 0o700 });
      check();
      const rootId = await ownedDir(this.sessionsRoot);
      check();
      await mkdir(baseDir, { mode: 0o700 });
      check();
      const id = await ownedDir(baseDir);
      check();
      await mkdir(profileDir, { mode: 0o700 });
      check();
      await mkdir(extDir, { mode: 0o700 });
      check();
      const manifest = {
        manifest_version: 3,
        name: "Session Isolation",
        version: "1.0.0",
        content_scripts: [
          {
            matches: ["<all_urls>"],
            js: ["fingerprint.js"],
            run_at: "document_start",
            all_frames: true,
            world: "MAIN",
          },
        ],
      };
      for (const [file, data] of [["manifest.json", JSON.stringify(manifest)], ["fingerprint.js", buildFingerprintInjectScript(fp)]]) {
        const path = join(extDir, file);
        await writeFile(path, data, { flag: "wx", mode: 0o600 });
        check();
        if (await readFile(path, "utf8") !== data) throw new Error("扩展文件校验失败。");
        check();
      }
      if (await ownedDir(this.sessionsRoot) !== rootId || await ownedDir(baseDir) !== id) throw new Error("临时目录已变化。");
      await ownedDir(profileDir);
      await ownedDir(extDir);
      check();
      const hostExcludes =
        proxy.host === "127.0.0.1"
          ? "EXCLUDE 127.0.0.1"
          : `EXCLUDE 127.0.0.1 , EXCLUDE ${proxy.host}`;

      const args = [
        `--user-data-dir=${profileDir}`,
        `--load-extension=${extDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--no-pings",
        "--disable-gpu-shader-disk-cache",
        "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,DialMediaRouteProvider,InterestFeedContentSuggestions,Translate",
        `--lang=${fp.language}`,
        `--window-size=${fp.windowWidth},${fp.windowHeight}`,
        `--proxy-server=${proxy.canonicalUrl}`,
        "--proxy-bypass-list=localhost;127.0.0.1;::1",
        `--host-resolver-rules=MAP * ~NOTFOUND , ${hostExcludes}`,
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--enforce-webrtc-ip-permission-check",
        "--new-window",
        targetUrl,
      ];
      const child = spawn(browser.path, args, { stdio: "ignore", windowsHide: false, shell: false });
      const gone = this.life.ownChild(child, controller.signal);
      let exited = false;
      let marker: Marker | undefined;
      const onGone = () => {
        if (exited) return;
        exited = true;
        if (marker) this.scheduleCleanup(marker);
      };
      child.once("exit", onGone);
      child.once("close", onGone);
      child.once("error", onGone);
      check();
      const verifyLive = () => {
        check();
        if (exited || child.exitCode != null || child.signalCode != null || !child.pid) throw new Error("浏览器提前退出。");
      };
      verifyLive();
      const metadata = { sessionId, pid: child.pid!, createdAt: Date.now() };
      await writeFile(join(baseDir, SESSION_META_FILE), JSON.stringify(metadata), { flag: "wx", mode: 0o600 });
      marker = metadata;
      if (exited) this.scheduleCleanup(marker);
      verifyLive();
      const recorded = await readMarker(baseDir, sessionId);
      if (recorded?.pid !== metadata.pid || recorded.createdAt !== metadata.createdAt) throw new Error("标记验证失败。");
      verifyLive();
      await new Promise<void>(resolve => {
        const stop = this.life.later(SPAWN_SETTLE_MS, finish);
        const signal = this.life.signal;
        function finish() { stop(); signal.removeEventListener("abort", finish); resolve(); }
        signal.addEventListener("abort", finish, { once: true });
        void gone.then(finish);
      });
      verifyLive();
      return { ok: true, browserName: browser.name, proxyUrl: proxy.canonicalUrl, fingerprintSummary: fp.summary };
    } catch {
      // Never remove a directory with no trustworthy marker. If metadata was
      // persisted, the next safe sweep can reclaim the profile after unload.
      controller.abort();
      return { ok: false, error: "浏览器启动失败、进程提前退出或隔离目录无法验证。" };
    }
  }

  dispose() { return this.life.dispose(); }
}
