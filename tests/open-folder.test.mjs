import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Run the plugin modules with isolated IPC, SDK and process dependencies.
// No running app, daemon or real file manager is used by these tests.
const require = createRequire(import.meta.url);
function compile(path) {
  const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const run = Function("exports", "require", "globalThis", "process", js);
  return (deps, globals = {}, env = process) => {
    const out = {};
    run(out, name => deps[name] ?? require(name), globals, env);
    return out;
  };
}
const web = compile("../client/web.ts");
const host = compile("../server/host-client.ts")({});
const server = compile("../server/open-workspace-folder.ts");
const unexpected = () => assert.fail("unexpected RPC or desktop call");
const invoke = async command => {
  assert.equal(command, "desktop_daemon_status");
  return { serverId: " local " };
};
const browser = (desktop, OS = "web") => web({
  react: {}, "react-native": { Platform: { OS } },
}, { window: { paseoDesktop: desktop } });

test("local desktop uses the file-manager target id and verified path without launching via RPC", async () => {
  const opened = [];
  const editor = {
    async listTargets(input) {
      assert.deepEqual(input, {});
      return [{ kind: "editor", id: "code" }, { kind: "file-manager", id: "explorer" }];
    },
    async openTarget(input) { opened.push(input); },
  };
  const api = browser({ invoke, editor });
  assert.equal(await api.folderHostId(unexpected), "local");
  assert.equal(await api.openInFileManager("local", async () => "C:\\目录 with spaces", unexpected), "desktop");
  assert.deepEqual(opened, [{ editorId: "explorer", workspacePath: "C:\\目录 with spaces" }]);
  await assert.rejects(browser({ editor }).folderHostId(unexpected), /本地主机/);
});

test("a bridge error, invalid path or absent target is surfaced without a second launch", async () => {
  const editor = { listTargets: async () => [], openTarget: unexpected };
  const api = browser({ invoke, editor });
  await assert.rejects(api.openInFileManager("local", async () => "/a", unexpected), /未找到/);
  editor.listTargets = async () => { throw new Error("list failed"); };
  await assert.rejects(api.openInFileManager("local", async () => "/a", unexpected), /list failed/);
  editor.listTargets = async () => [{ kind: "file-manager", id: "finder" }];
  for (const path of [" ", undefined, " /a "]) {
    await assert.rejects(api.openInFileManager("local", async () => path, unexpected), /目录/);
  }
  await assert.rejects(api.openInFileManager("other", async () => "/a", unexpected), /本地主机/);
  await assert.rejects(api.openInFileManager("local", async () => { throw Error("stale"); }, unexpected), /stale/);
  editor.openTarget = async () => { throw new Error("open failed"); };
  await assert.rejects(api.openInFileManager("local", async () => "/a", unexpected), /open failed/);
});

test("missing desktop capabilities use only the matching host RPC and require acknowledgement", async () => {
  const partial = browser({ invoke, editor: { listTargets: unexpected } });
  assert.equal(await partial.folderHostId(async () => "remote"), undefined);
  const native = browser({ invoke: unexpected, editor: { listTargets: unexpected, openTarget: unexpected } }, "ios");
  for (const api of [partial, browser(), native]) {
    assert.equal(await api.folderHostId(async () => "local"), "local");
    assert.equal(await api.openInFileManager("local", unexpected, async () => ({ ok: true })), "rpc");
    await assert.rejects(api.openInFileManager("local", unexpected, async () => ({ ok: false })), /未确认/);
    await assert.rejects(api.openInFileManager("local", unexpected, async () => { throw new Error("offline"); }), /offline/);
  }
});

const directory = realpathSync(fileURLToPath(new URL(".", import.meta.url)));
const input = { hostId: "host", workspaceId: "test" };
const context = (patch = {}) => ({
  paseo: {
    hosts: { list: async () => ({ self: { serverId: "host" } }) },
    workspaces: { ref: id => ({ refresh: async () => ({ id, workspaceDirectory: directory, ...patch }) }) },
  },
});
function windows(spawn) {
  return server({ "./host-client": host, "node:child_process": { spawn } },
    {}, { platform: "win32", env: {} }).showWorkspaceFolder;
}

test("desktop verification returns a real directory without launching and rejects stale paths", async () => {
  const show = windows(unexpected);
  const validate = { hostId: "host", validateWorkspaceId: "test", expectedDirectory: directory };
  assert.deepEqual(await show(validate, context()), { ok: true, verifiedDirectory: directory });
  await assert.rejects(show({ ...validate, expectedDirectory: "/different" }, context()), /目录/);
  await assert.rejects(show(validate, context({ workspaceDirectory: fileURLToPath(import.meta.url) })), /目录/);
  await assert.rejects(show(validate, context({ internal: true })), /不可用/);
  await assert.rejects(show({ ...validate, hostId: "other" }, context()), /主机/);
});

test("Windows launches Explorer detached with a single folder argument and accepts shell handoff", async () => {
  let unrefs = 0;
  const show = windows((command, args, options) => {
    assert.equal(basename(command), "explorer.exe");
    assert.deepEqual(args, [directory]);
    assert.deepEqual(options, { detached: true, shell: false, stdio: "ignore" });
    const child = Object.assign(new EventEmitter(), { unref() { unrefs++; } });
    queueMicrotask(() => { child.emit("spawn"); child.emit("close", 1); });
    return child;
  });
  assert.deepEqual(await show(input, context()), { ok: true });
  assert.equal(unrefs, 1);
});

test("RPC rejects mismatched hosts, stale workspaces and non-directories before launch", async () => {
  const show = windows(unexpected);
  await assert.rejects(show({ ...input, hostId: "other" }, context()), /主机/);
  for (const patch of [{ id: "other" }, { internal: true }, { archivingAt: "now" }]) {
    await assert.rejects(show(input, context(patch)), /不可用/);
  }
  for (const path of ["relative", fileURLToPath(import.meta.url)]) {
    await assert.rejects(show(input, context({ workspaceDirectory: path })), /目录/);
  }
});

test("Explorer spawn errors and immediate process failures reach the menu", async () => {
  for (const event of ["error", "close"]) {
    const show = windows(() => {
      const child = Object.assign(new EventEmitter(), { unref() {} });
      queueMicrotask(() => {
        if (event === "error") child.emit("error", new Error("ENOENT"));
        else { child.emit("spawn"); child.emit("close", 5); }
      });
      return child;
    });
    await assert.rejects(show(input, context()), event === "error" ? /ENOENT/ : /启动失败/);
  }
});
