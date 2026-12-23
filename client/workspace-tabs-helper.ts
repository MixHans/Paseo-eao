import type { PluginWorkspaceLayout } from "@getpaseo/plugin/client";

export type LayoutResolver = (workspaceId: string) => PluginWorkspaceLayout;
type Target = { id: string; workspaceId: string | null };
type Tab = ReturnType<PluginWorkspaceLayout["get"]>["tabs"][number];

function agentOf(tab: Tab) {
  const id = tab.params?.agentId;
  return tab.panelId === "paseo/agent" && typeof id === "string" && id ? id : null;
}

// Scope each snapshot to one installation and one scan. Never cache across commits.
export function tabSnapshot(resolve: LayoutResolver) {
  const snapshots = new Map<string, Set<string> | null>();
  return ({ id, workspaceId }: Target): "open" | "closed" | "unknown" => {
    if (!workspaceId) return "unknown";
    if (!snapshots.has(workspaceId)) {
      try {
        const layout = resolve(workspaceId);
        if (layout.workspaceId !== workspaceId) return "unknown";
        const agents = new Set<string>();
        for (const tab of layout.get().tabs) {
          if (tab.panelId !== "paseo/agent") continue;
          const agent = agentOf(tab);
          if (!agent) throw new Error("无法识别会话标签");
          agents.add(agent);
        }
        snapshots.set(workspaceId, agents);
      } catch {
        snapshots.set(workspaceId, null);
      }
    }
    const agents = snapshots.get(workspaceId);
    return !agents ? "unknown" : agents.has(id) ? "open" : "closed";
  };
}

export function originalTab(layout: PluginWorkspaceLayout, agentId: string) {
  const { tabs, focusedTabId } = layout.get();
  const matches = tabs.filter(tab => agentOf(tab) === agentId);
  return matches.length === 1 ? matches[0].id : matches.find(tab => tab.id === focusedTabId)?.id;
}

export function closeOriginalTab(layout: PluginWorkspaceLayout, tabId: string, agentId: string) {
  const tab = layout.get().tabs.find(tab => tab.id === tabId);
  if (!tab || agentOf(tab) !== agentId) return false;
  layout.close(tabId);
  return true;
}
