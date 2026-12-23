import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { queryKey } from "./query-keys";
import { useLive } from "./use-live";
import type { LayoutResolver } from "./workspace-tabs-helper";
import { Platform, Pressable, Text, View } from "react-native";
import { openCleanBrowser } from "../shared/cli";
import {
  getWorkflowSettings,
  updateWorkflowSettings,
} from "../shared/workflow";
import { ArchiveScreen } from "./archive-screen";
import { CliLoginView } from "./cli-login-view";
import { CliUpdateView } from "./cli-update-view";
import { ImportScreen } from "./import-screen";

type ExtensionTab = "import" | "archive" | "cli-update" | "cli-login";

const TABS: { id: ExtensionTab; label: string }[] = [
  { id: "import", label: "批量导入" },
  { id: "archive", label: "归档清理" },
  { id: "cli-update", label: "CLI 版本更新" },
  { id: "cli-login", label: "CLI 登录" },
];

type Props = PluginScreenProps & { resolveLayout: LayoutResolver };

export function ExtensionsScreen(props: Props) {
  return <HostExtensions key={props.host.id} {...props} />;
}

function HostExtensions(props: Props) {
  const live = useLive();
  const { theme, layout, host } = props;
  const isMobileNative = Platform.OS !== "web";
  const initialTab =
    (props.params?.tab as ExtensionTab | undefined) &&
    TABS.some((t) => t.id === props.params?.tab)
      ? (props.params?.tab as ExtensionTab)
      : "import";
  const [activeTab, setActiveTab] = useState<ExtensionTab>(initialTab);
  useEffect(() => { setActiveTab(initialTab); }, [initialTab, props.params?.tab]);
  const [experienceModalOpen, setExperienceModalOpen] = useState(false);

  const launchCleanBrowser = useRpc(openCleanBrowser);
  const readWorkflow = useRpc(getWorkflowSettings);
  const writeWorkflow = useRpc(updateWorkflowSettings);
  const cache = useQueryClient();
  const toast = useToast();

  const workflowKey = queryKey(host.id, "workflow-settings");
  const workflowQuery = useQuery({
    queryKey: workflowKey,
    queryFn: () => readWorkflow({}),
    enabled: experienceModalOpen,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const workflowMutation = useMutation({
    networkMode: "always",
    mutationFn: (patch: {
      autoOpenSubagentTab?: boolean;
      autoCleanArchivedEnabled?: boolean;
      autoCleanArchivedDays?: number;
    }) => writeWorkflow({ ...patch, hostId: host.id }),
    onSuccess: (next) => {
      if (!live.current) return;
      cache.setQueryData(workflowKey, next);
      void workflowQuery.refetch();
      toast.show("已保存设置", { variant: "success" });
    },
    onError: (err) => {
      if (!live.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`保存失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const cleanBrowserMutation = useMutation({
    networkMode: "always",
    mutationFn: () => launchCleanBrowser({}),
    onSuccess: (res) => {
      if (!live.current) return;
      if (res.ok) {
        const detail = [res.fingerprintSummary, res.proxyUrl].filter(Boolean).join(" · ");
        toast.show(
          detail
            ? `已打开全新纯净 ${res.browserName ?? "浏览器"}（${detail}）`
            : `已打开全新纯净 ${res.browserName ?? "浏览器"}（关窗自动销毁）`,
          { variant: "success" },
        );
      } else {
        toast.show(res.error || "启动纯净浏览器失败", { variant: "warning" });
      }
    },
    onError: (err) => {
      if (!live.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`启动纯净浏览器失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const wfState = workflowQuery.data;
  const wfBusy = workflowQuery.isFetching || workflowMutation.isPending;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: layout.compact ? 12 : 24,
          paddingVertical: 10,
        }}
      >
        <View
          style={{
            alignSelf: "center",
            width: "100%",
            maxWidth: 800,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: layout.compact ? "nowrap" : "wrap",
            gap: 8,
          }}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            {TABS.map((tab) => {
              const active = tab.id === activeTab;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setActiveTab(tab.id)}
                  style={{
                    paddingHorizontal: layout.compact ? 11 : 14,
                    paddingVertical: 7,
                    borderRadius: 8,
                    backgroundColor: active
                      ? theme.colors.accent
                      : theme.colors.surface2,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: active
                        ? theme.colors.accentForeground ?? "#ffffff"
                        : theme.colors.foreground,
                      fontSize: layout.compact ? 12 : 13,
                      fontWeight: active ? "600" : "500",
                    }}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {!isMobileNative ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开全新纯净浏览器"
                disabled={cleanBrowserMutation.isPending}
                onPress={() => cleanBrowserMutation.mutate()}
                style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: layout.compact ? 8 : 10,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  opacity: cleanBrowserMutation.isPending ? 0.6 : 1,
                  backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon name="Globe" size={14} color={theme.colors.foreground} />
                {!layout.compact ? (
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {cleanBrowserMutation.isPending ? "启动中…" : "纯净浏览器"}
                  </Text>
                ) : null}
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="体验优化"
              onPress={() => setExperienceModalOpen(true)}
              style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: layout.compact ? 8 : 10,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
              })}
            >
              <Icon name="SlidersHorizontal" size={14} color={theme.colors.foreground} />
              {!layout.compact ? (
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  体验优化
                </Text>
              ) : null}
            </Pressable>
          </View>
        </View>
      </View>

      <View style={{ flex: 1 }}>
        {activeTab === "import" && <ImportScreen {...props} />}
        {activeTab === "archive" && <ArchiveScreen {...props} />}
        {activeTab === "cli-update" && <CliUpdateView {...props} />}
        {activeTab === "cli-login" && <CliLoginView {...props} />}
      </View>

      {experienceModalOpen ? (
        <Modal
          title="体验优化"
          icon={<Icon name="SlidersHorizontal" size={18} color={theme.colors.foreground} />}
          open
          onOpenChange={setExperienceModalOpen}
        >
          <Modal.Content>
            <SettingsCard>
              {workflowQuery.isError ? (
                <SettingsAction
                  label="无法读取体验优化设置"
                  error={
                    workflowQuery.error instanceof Error
                      ? workflowQuery.error.message
                      : String(workflowQuery.error)
                  }
                  actionLabel="重试"
                  onPress={() => {
                    void workflowQuery.refetch();
                  }}
                />
              ) : (
                <>
                  <SettingsAction
                    label="子代理自动弹出为新标签页"
                    hint={
                      wfState
                        ? wfState.autoOpenSubagentTab
                          ? "当前状态：已开启（创建可交互 Paseo 子代理时自动在当前工作区打开标签页）"
                          : "当前状态：已关闭"
                        : "读取中…"
                    }
                    actionLabel={wfState?.autoOpenSubagentTab ? "关闭" : "开启"}
                    disabled={wfBusy || !wfState}
                    onPress={() => {
                      if (!wfState) return;
                      workflowMutation.mutate({
                        autoOpenSubagentTab: !wfState.autoOpenSubagentTab,
                      });
                    }}
                  />
                  <SettingsAction
                    label={`归档超 ${wfState?.autoCleanArchivedDays ?? 15} 天自动彻底清理`}
                    hint={
                      wfState
                        ? [
                            wfState.autoCleanArchivedEnabled
                              ? "当前状态：已开启（每 6 小时静默检查，0 模型额度）"
                              : "当前状态：已关闭（默认关闭以防误删历史数据）",
                            wfState.expiredCountStatus === "error"
                              ? "当前超期归档：暂时无法统计"
                              : wfState.expiredCountStatus === "ok"
                                ? `当前超期归档：${wfState.expiredArchivedCount} 条`
                                : "当前超期归档：统计中…",
                            wfState.lastAutoCleanAt ? `上次检查：${wfState.lastAutoCleanAt}` : null,
                            wfState.lastAutoCleanSummary
                              ? `上次记录：${wfState.lastAutoCleanSummary}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join("\n")
                        : "读取中…"
                    }
                    actionLabel={wfState?.autoCleanArchivedEnabled ? "关闭" : "开启"}
                    disabled={wfBusy || !wfState}
                    onPress={() => {
                      if (!wfState) return;
                      workflowMutation.mutate({
                        autoCleanArchivedEnabled: !wfState.autoCleanArchivedEnabled,
                      });
                    }}
                  />
                </>
              )}
              <SettingsRow
                label="侧边栏项目内置顶"
                hint="请前往 Paseo「设置 → 侧边栏 → 侧边栏视图」选择「项目内置顶」（0 补丁、桌面与手机全端支持）。"
              />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
