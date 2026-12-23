import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCliTask } from "./cli-task";
import { queryKey } from "./query-keys";
import { useLive } from "./use-live";
import { View } from "react-native";
import {
  cancelCliUpdate,
  checkCliVersions,
  pollCliUpdate,
  startCliUpdate,
  type CliTarget,
  type CliUpdateJob,
  type CliVersionItem,
} from "../shared/cli";

function versionChange(job: CliUpdateJob) {
  if (!job.afterVersion) return "";
  return job.beforeVersion && job.beforeVersion !== job.afterVersion
    ? `（v${job.beforeVersion} → v${job.afterVersion}）` : `（v${job.afterVersion}）`;
}

function versionSummary(item: CliVersionItem): string {
  const current = item.currentVersion ? `v${item.currentVersion}` : "未检测到";
  if (!item.supportsRemoteCheck) {
    return `当前版本：${current}`;
  }
  const latest = item.latestVersion ? `v${item.latestVersion}` : "查询失败";
  if (item.hasUpdate === true) {
    return `当前 ${current} → 最新 ${latest}（有可用更新）`;
  }
  if (item.hasUpdate === false) {
    return `当前 ${current}（已是最新 ${latest}）`;
  }
  return `当前 ${current} / 最新 ${latest}`;
}

export function CliUpdateView(props: PluginScreenProps) {
  return <HostUpdates key={props.host.id} {...props} />;
}

function HostUpdates({ theme, host, layout }: PluginScreenProps) {
  const live = useLive();
  const check = useRpc(checkCliVersions);
  const startUpdate = useRpc(startCliUpdate);
  const pollUpdate = useRpc(pollCliUpdate);
  const cancelUpdate = useRpc(cancelCliUpdate);
  const toast = useToast();

  const query = useQuery({
    queryKey: queryKey(host.id, "cli-versions"),
    queryFn: () => check({}),
    refetchOnWindowFocus: false,
    retry: false,
  });

  function finished(job: CliUpdateJob) {
    const name = job.target === "codex" ? "Codex CLI" : "Antigravity CLI";
    const success = job.status === "succeeded";
    toast.show(success ? `${name} 更新完成${versionChange(job)}` : `${name} 更新未完成：${job.error ?? ""}`,
      { variant: success ? "success" : "warning" });
    void query.refetch();
  }
  const poll = (jobId: string) => pollUpdate({ jobId });
  const codex = useCliTask(host.id, "update", "codex", poll, finished);
  const antigravity = useCliTask(host.id, "update", "antigravity", poll, finished);
  const jobs = { codex, antigravity };

  const starter = useMutation({
    networkMode: "always",
    mutationFn: (target: CliTarget) => jobs[target].start(() => startUpdate({ target })),
    onError: err => {
      if (live.current) toast.show(`启动更新失败：${err.message}`, { variant: "warning" });
    },
    gcTime: 0, retry: false,
  });
  const canceller = useMutation({
    networkMode: "always",
    mutationFn: async (jobId: string) => {
      if (!(await cancelUpdate({ jobId })).ok) throw new Error("任务已结束或无法取消");
    },
    onError: err => {
      if (live.current) toast.show(`取消更新失败：${err.message}`, { variant: "warning" });
    },
    onSettled: (_, __, id) => {
      for (const job of Object.values(jobs)) if (job.current(id)) job.retry();
    },
    retry: false,
  });
  const items = query.data?.items ?? [];
  const busy = query.isFetching || starter.isPending;

  if (query.isPending && !codex.id && !antigravity.id) return <Loading />;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView
        contentContainerStyle={{
          alignSelf: "center",
          width: "100%",
          maxWidth: 800,
          padding: layout.compact ? 16 : 24,
          gap: 16,
        }}
      >
        <SettingsSection title="CLI 版本检查与原地更新">
          <SettingsCard>
            <SettingsAction
              label={
                query.isError
                  ? "版本检查失败"
                  : query.isFetching
                    ? "正在检查版本…"
                    : "已加载 Codex 与 Antigravity CLI 版本信息"
              }
              error={query.error?.message}
              actionLabel={query.isFetching ? "检查中…" : "重新检查"}
              disabled={busy}
              onPress={() => {
                void query.refetch();
              }}
            />
          </SettingsCard>

          {items.map((item) => {
            const isUpdatingThis = !!jobs[item.target].id;
            const actionLabel = isUpdatingThis
              ? "正在更新…"
              : item.supportsRemoteCheck
                ? item.hasUpdate
                  ? "立即更新"
                  : "重新安装/更新"
                : "检查并更新";
            return (
              <SettingsCard key={item.target}>
                <SettingsAction
                  label={item.label}
                  hint={versionSummary(item)}
                  error={item.error}
                  actionLabel={actionLabel}
                  disabled={busy || isUpdatingThis}
                  onPress={() => {
                    starter.mutate(item.target);
                  }}
                />
                <SettingsRow
                  label="程序路径"
                  hint={[item.commandPath, item.note].filter(Boolean).join("\n")}
                />
              </SettingsCard>
            );
          })}

          {(["codex", "antigravity"] as const).map(target => {
            const { task, id, error, retry } = jobs[target];
            const name = target === "codex" ? "Codex CLI" : "Antigravity CLI";
            if (!id && !error && !task) return null;
            return (
              <SettingsCard key={target + "-job"}>
                {error && id ? <SettingsAction label={name} error={error} actionLabel="恢复查询" onPress={retry} /> : null}
                {id ? (
                  <SettingsAction
                    label={error ? `${name} 更新状态未知` : `${name} 正在后台更新…`}
                    hint={task?.output || "正在查询任务状态…"}
                    actionLabel="取消更新"
                    disabled={canceller.isPending}
                    onPress={() => canceller.mutate(id)}
                  />
                ) : (
                  <SettingsRow
                    label={`${name} ${task?.status === "succeeded" ? "更新完成" : "更新未完成"}${task ? versionChange(task) : ""}`}
                    hint={task?.output || undefined}
                    error={error || task?.error}
                  />
                )}
              </SettingsCard>
            );
          })}
        </SettingsSection>
      </ScrollView>
    </View>
  );
}
