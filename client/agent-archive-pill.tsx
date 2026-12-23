import {
  useRpc,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useLive } from "./use-live";
import { closeOriginalTab, originalTab } from "./workspace-tabs-helper";
import {
  archiveAgentSafely,
  inspectAgentRelation,
  type AgentRelation,
} from "../shared/workflow";

export function AgentArchivePill(props: PluginComposerPillItemProps) {
  return <TargetPill key={JSON.stringify([props.host.id, props.workspaceId, props.agentId])} {...props} />;
}

type Review = { relation: AgentRelation; tabId: string };

function TargetPill({
  host,
  agentId,
  workspaceId,
  theme,
}: PluginComposerPillItemProps) {
  const inspectRelation = useRpc(inspectAgentRelation);
  const archiveSafely = useRpc(archiveAgentSafely);
  const layout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const live = useLive();
  const inFlight = useRef(false);
  const [review, setReview] = useState<Review | null>(null);
  const confirmRelation = review?.relation;
  const action = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (confirmed: Review | null) => {
      if (!live.current || layout.workspaceId !== workspaceId) return;
      const tabId = confirmed?.tabId ?? originalTab(layout, agentId);
      if (!tabId || originalTab(layout, agentId) !== tabId) throw new Error("原标签已关闭或目标发生变化");
      const target = { agentId, workspaceId, hostId: host.id };
      const relation = confirmed?.relation ?? await inspectRelation(target);
      if (!live.current) return;
      if (relation.agentId !== agentId || !relation.relationStamp) throw new Error("无法核实原会话关系");
      if (!confirmed && (relation.isRunning || relation.hasParent || relation.childCount)) {
        setReview({ relation, tabId });
        return;
      }
      if (originalTab(layout, agentId) !== tabId) throw new Error("原标签已发生变化");
      const result = await archiveSafely({
        ...target,
        relationStamp: relation.relationStamp,
        allowRunning: confirmed?.relation.isRunning === true,
      });
      if (!live.current) return;
      if (result.needsReconfirm && result.relation?.agentId === agentId) {
        setReview({ relation: result.relation, tabId });
        toast.show("会话关系或运行状态已变化，请重新确认", { variant: "warning" });
        return;
      }
      setReview(null);
      if (!result.ok) throw new Error(result.error || "无法确认归档结果，请刷新核对");
      try {
        closeOriginalTab(layout, tabId, agentId);
        toast.show("已归档当前会话", { variant: "success" });
      } catch {
        toast.show("会话已归档，原标签关闭失败，请检查布局", { variant: "warning" });
      }
    },
    onError: (err) => {
      if (!live.current) return;
      setReview(null);
      toast.show(`无法完成操作：${err.message}。请核对会话状态。`, { variant: "warning" });
    },
    onSettled: () => { inFlight.current = false; },
  });

  function run(confirmed: Review | null) {
    if (!live.current || inFlight.current) return;
    inFlight.current = true;
    action.mutate(confirmed);
  }

  function closeTabOnly() {
    if (!live.current || inFlight.current || !review) return;
    setReview(null);
    try {
      if (!closeOriginalTab(layout, review.tabId, agentId)) {
        toast.show("原标签已关闭或已变化", { variant: "warning" });
      }
    } catch {
      toast.show("关闭标签失败，请检查布局", { variant: "warning" });
    }
  }

  const busy = action.isPending;

  return (
    <>
      <ComposerPill
        icon="Archive"
        label={busy ? "处理中…" : "关闭并归档"}
        disabled={busy}
        onPress={() => {
          run(null);
        }}
      />

      {confirmRelation ? (
        <Modal
          title={
            confirmRelation.hasParent || confirmRelation.childCount > 0
              ? "检测到父子代理关系"
              : confirmRelation.isRunning ? "会话正在运行中" : "会话关系已变化"
          }
          icon={<Icon name="Archive" size={18} color={theme.colors.statusWarning} />}
          open
          onOpenChange={(open) => {
            if (!open && !inFlight.current) setReview(null);
          }}
        >
          <Modal.Content>
            <SettingsCard>
              <SettingsRow
                label={confirmRelation.title}
                hint={[
                  confirmRelation.isRunning
                    ? "当前会话或关联子代理正在运行，归档可能中断正在执行的任务。"
                    : null,
                  confirmRelation.hasParent
                    ? "当前窗口是子代理，仍关联着父代理。"
                    : null,
                  confirmRelation.childCount > 0
                    ? `当前窗口有 ${confirmRelation.childCount} 个未归档子代理（${confirmRelation.childTitles.join("、")}）；归档父代理会触发 Paseo 级联归档或解除父子关联。`
                    : null,
                ]
                  .filter(Boolean)
                  .join("\n")}
              />
              {confirmRelation.hasParent && confirmRelation.childCount === 0 ? (
                <SettingsAction
                  label="保留父子联动，仅关闭当前标签页"
                  actionLabel="仅关闭窗口"
                  disabled={busy}
                  onPress={closeTabOnly}
                />
              ) : null}
              <SettingsAction
                label="确认归档此会话（归档后可在归档区找回）"
                actionLabel={busy ? "正在归档…" : confirmRelation.isRunning ? "确认中断并归档" : "确认归档"}
                disabled={busy}
                onPress={() => {
                  if (review) run(review);
                }}
              />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
