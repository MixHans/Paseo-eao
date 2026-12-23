import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AgentArchivePill } from "./client/agent-archive-pill";
import { ExtensionsScreen } from "./client/extensions-screen";
import { HiddenSubagentsPill } from "./client/hidden-subagents-pill";
import { ProjectPinnedSidebarView } from "./client/project-pinned-sidebar-view";
import { SidebarUsageCard } from "./client/sidebar-usage-card";
import { subagentCreated } from "./shared/workflow";

function ExtensionsItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Blocks"
      active={currentScreen?.screenId === "extensions"}
      onPress={() => openScreen({ screenId: "extensions" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const resolveLayout = (id: string) => client.workspaceLayout(id);

  const removeScreen = client.addScreen({
    id: "extensions",
    title: "拓展功能",
    Component: props => <ExtensionsScreen {...props} resolveLayout={resolveLayout} />,
  });
  const removeItem = client.addSidebarHeaderItem({
    id: "extensions",
    title: "拓展功能",
    Component: ExtensionsItem,
  });
  const removeUsageCard = client.addSidebarFooterItem({
    id: "cli-usage",
    title: "额度已用",
    Component: SidebarUsageCard,
  });
  const removeArchivePill = client.addComposerPillItem({
    id: "agent-archive-pill",
    title: "关闭并归档",
    Component: AgentArchivePill,
  });
  const removeHiddenPill = client.addComposerPillItem({
    id: "hidden-subagents-pill",
    title: "隐藏子任务",
    Component: HiddenSubagentsPill,
  });
  const removeProjectPinnedView = client.addSidebarView({
    id: "project-pinned-mobile",
    title: "项目内置顶",
    Component: ProjectPinnedSidebarView,
  });

  // Auto-open interactive Paseo subagents as a new background tab in the window
  // where the parent agent tab is currently open.
  const limit = 500;
  const opened = new Set<string>();
  const pending = new Map<string, ReturnType<typeof setTimeout> | null>();
  let disposed = false;
  const unsubscribeSubagents = client.subscribe(subagentCreated, {}, event => {
    const { hostId, workspaceId, agentId, parentAgentId, parentServerId } = event;
    if (disposed || parentServerId && parentServerId !== hostId || agentId === parentAgentId) return;
    const key = JSON.stringify([hostId, workspaceId, agentId]);
    if (opened.has(key) || pending.has(key) || pending.size >= limit) return;
    const tryOpen = async (attempt: number) => {
      pending.set(key, null);
      try {
        const { self } = await client.paseo.hosts.list();
        if (disposed || self.serverId !== hostId) return;
        const layout = resolveLayout(workspaceId);
        if (layout.workspaceId !== workspaceId) return;
        const tabs = layout.get().tabs;
        const hasAgent = (id: string) => tabs.some(t => t.panelId === "paseo/agent" && t.params.agentId === id);
        if (hasAgent(agentId) || (hasAgent(parentAgentId) &&
            layout.open({ panelId: "paseo/agent", params: { agentId } }, { intent: "background" }).tabId)) {
          if (opened.size >= limit) opened.delete(opened.values().next().value!);
          opened.add(key);
          return;
        }
      } catch {
        // Layout and host discovery can be temporarily unavailable at creation.
      } finally {
        pending.delete(key);
      }
      if (!disposed && attempt < 3) {
        pending.set(key, setTimeout(() => void tryOpen(attempt + 1), 500));
      }
    };
    void tryOpen(0);
  });

  return () => {
    disposed = true;
    for (const timer of pending.values()) if (timer) clearTimeout(timer);
    pending.clear();
    opened.clear();
    unsubscribeSubagents();
    removeProjectPinnedView();
    removeHiddenPill();
    removeArchivePill();
    removeUsageCard();
    removeItem();
    removeScreen();
  };
}
