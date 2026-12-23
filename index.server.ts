import type { PluginServerContext } from "@getpaseo/plugin/server";
import { openWorkspaceFolder, setWorkspaceReadState, sidebarHostSettings } from "./shared/sidebar";
import { registerArchiveDeletion } from "./server/archive-delete";
import { registerPolicy } from "./server/cleanup-policy";
import { registerCliTools } from "./server/cli";
import { registerHiddenSubagents } from "./server/hidden-subagents";
import { applyWorkspaceReadState, hostPool, withHostClient } from "./server/host-client";
import { registerImports } from "./server/import";
import { Lifecycle } from "./server/lifecycle";
import { showWorkspaceFolder } from "./server/open-workspace-folder";
import { registerWorkflowTools } from "./server/workflow";

export default function register(server: PluginServerContext) {
  const life = new Lifecycle();
  server.registerSettings(sidebarHostSettings);
  server.handle(openWorkspaceFolder, (input, context) => life.track(showWorkspaceFolder(input, context, life.signal)));
  server.handle(setWorkspaceReadState, async (input, context) => {
    const changed = await withHostClient(context, client => applyWorkspaceReadState(client, input, life.signal), input.hostId);
    return changed ? { ok: true, changed } as const : { ok: true } as const;
  });
  const invalidateImports = registerImports(server, life.signal);
  const invalidate = registerPolicy(server, life, invalidateImports);
  registerArchiveDeletion(server, life.signal, invalidate);
  const cleanupCli = registerCliTools(server);
  const cleanupWorkflow = registerWorkflowTools(server, life, invalidate);
  registerHiddenSubagents(server, life);
  let closing: Promise<void> | undefined;
  return () => {
    if (!closing) {
      cleanupWorkflow();
      invalidate();
      life.track(hostPool.dispose());
      closing = Promise.all([life.dispose(), cleanupCli()]).then(() => {});
    }
    return closing;
  };
}
