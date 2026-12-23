import { useSubscription, useWorkspaceLayout, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill, Modal, SettingsAction, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { hiddenSubagentsChanged, type HiddenSubagentItem } from "../shared/hidden-subagents";

const statusText = {
  initializing: "初始化中", running: "运行中", idle: "空闲", closed: "已关闭", error: "异常",
};

function summary(items: HiddenSubagentItem[]) {
  const active = items.filter(item =>
    item.status === "running" || item.status === "initializing" || item.pendingPermissionsCount > 0);
  const pending = active.reduce((count, item) => count + item.pendingPermissionsCount, 0);
  const running = active.some(item => item.status === "running" || item.status === "initializing");
  return [
    `隐藏子任务 ${items.length}`,
    running && `${active.length} 运行中`,
    pending > 0 && `${pending} 待审批`,
  ].filter(Boolean).join(" · ");
}

export function HiddenSubagentsPill(props: PluginComposerPillItemProps) {
  return <TargetPill key={JSON.stringify([props.host.id, props.workspaceId, props.agentId])} {...props} />;
}

function TargetPill({ host, workspaceId, agentId }: PluginComposerPillItemProps) {
  const [items, setItems] = useState<HiddenSubagentItem[]>([]);
  const [open, setOpen] = useState(false);
  const layout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const subscription = useSubscription(hiddenSubagentsChanged, { hostId: host.id, agentId }, event => {
    setItems(event.items);
    if (event.items.length === 0) setOpen(false);
  });
  if (items.length === 0 || subscription.status === "error" || subscription.status === "closed") return null;
  const label = summary(items);

  function reveal(child: HiddenSubagentItem) {
    if (child.workspaceId !== workspaceId) {
      toast.show(child.workspaceId ? "该子任务位于其他工作区，请前往对应工作区查看。" : "该子任务没有可用的工作区。",
        { variant: "warning" });
      return;
    }
    try {
      if (layout.workspaceId !== workspaceId || !layout.open({
        panelId: "paseo/agent", params: { agentId: child.id },
      }, { intent: "reveal" }).tabId) throw new Error("未能定位会话标签页。");
      setOpen(false);
    } catch {
      toast.show("打开子任务对话失败，请检查当前工作区和会话是否可用。", { variant: "warning" });
    }
  }

  return (
    <>
      <ComposerPill icon="EyeOff" label={label} title={label} onPress={() => setOpen(true)} />
      {open ? (
        <Modal title="隐藏子任务" open onOpenChange={setOpen}>
          <Modal.Content>
            <SettingsCard>
              {items.map(item => (
                <SettingsAction
                  key={item.id}
                  label={item.title || item.id.slice(0, 8)}
                  hint={[
                    statusText[item.status],
                    item.pendingPermissionsCount > 0 && `${item.pendingPermissionsCount} 待审批`,
                    [item.provider, item.model].filter(Boolean).join(" / "),
                  ].filter(Boolean).join(" · ")}
                  actionLabel="打开对话"
                  onPress={() => reveal(item)}
                />
              ))}
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
