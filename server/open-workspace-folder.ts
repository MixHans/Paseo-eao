import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { openWorkspaceFolder } from "../shared/sidebar";
import { currentHost, requireActiveWorkspace } from "./host-client";

export async function showWorkspaceFolder(
  input: RpcInput<typeof openWorkspaceFolder>,
  context: PluginHandlerContext,
  signal?: AbortSignal,
): Promise<RpcOutput<typeof openWorkspaceFolder>> {
  const workspaceId = "validateWorkspaceId" in input ? input.validateWorkspaceId : input.workspaceId;
  await currentHost(context, input.hostId);
  const workspace = requireActiveWorkspace(await context.paseo.workspaces.ref(workspaceId).refresh(), workspaceId);
  const path = workspace.workspaceDirectory;
  if (!path || !isAbsolute(path)) throw new Error("工作区没有可用的目录。");
  const folder = await realpath(path);
  if (!(await stat(folder)).isDirectory()) throw new Error("工作区路径不是目录。");

  if (signal?.aborted) throw new Error("插件已停用。");
  if ("validateWorkspaceId" in input) {
    if (path !== input.expectedDirectory || folder.trim() !== folder) throw new Error("工作区目录已改变或无效。");
    return { ok: true, verifiedDirectory: folder };
  }

  const windows = process.platform === "win32";
  const command = windows ? join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")
    : process.platform === "darwin" ? "/usr/bin/open"
    : process.platform === "linux" ? "xdg-open" : null;
  if (!command) throw new Error("当前主机不支持打开文件管理器。");
  // Use Finder explicitly so a workspace ending in .app isn't launched.
  const args = process.platform === "darwin" ? ["-a", "Finder", folder] : [folder];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: "ignore", detached: true });
    let startup: ReturnType<typeof setTimeout> | undefined;
    child.once("error", error => {
      clearTimeout(startup);
      reject(error);
    });
    // File managers (Explorer, xdg-open) may stay alive as the window owner,
    // or hand off to the existing shell. Catch immediate launch failures then unref.
    child.once("spawn", () => {
      child.unref();
      startup = setTimeout(resolve, 1500);
    });
    child.once("close", (code, signal) => {
      clearTimeout(startup);
      if (code === 0 || (windows && code === 1)) resolve();
      else reject(new Error(`文件管理器启动失败（${signal ?? code}）。`));
    });
  });
  return { ok: true };
}
