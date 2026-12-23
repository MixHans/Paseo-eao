import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  copyText, Icon, Modal, ScrollView, SettingsAction, SettingsCard, SettingsInput,
  SettingsRow, SettingsSection, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Platform, Share, View } from "react-native";
import {
  cancelCliLogin, getCliAuthStatus, logoutCli, openCleanBrowser, pollCliLogin,
  startCliLogin, submitCliLoginCode, type CliLoginSession, type CliTarget,
} from "../shared/cli";
import { useCliTask } from "./cli-task";
import { invalidateUsage, queryKey } from "./query-keys";
import { useLive } from "./use-live";
import { copyWebText } from "./web";

type Reset = { hostId: string; codexHome: string; codexResetToken: string };
const native = Platform.OS !== "web";
const label = (target: CliTarget) => target === "codex" ? "Codex CLI" : "Antigravity CLI";

async function copyToClipboard(text: string) {
  try {
    await copyText(text);
    return true;
  } catch {
    return copyWebText(text).then(() => true, () => false);
  }
}

function Authorization({ session, refresh, openBrowser, workspaceId, hostId }: {
  session: CliLoginSession; refresh: () => void;
  openBrowser?: NonNullable<PluginScreenProps["navigation"]>["openBrowser"];
  workspaceId?: string | null; hostId: string;
}) {
  const live = useLive();
  const { sessionId, target, url } = session;
  const codex = target === "codex";
  const toast = useToast();
  const [input, setInput] = useState("");
  const [raw, setRaw] = useState(!codex);
  const [notice, setNotice] = useState("");
  const submitCode = useRpc(submitCliLoginCode);
  const launch = useRpc(openCleanBrowser);
  const [sent, setSent] = useState(false);
  function warn(message: string) {
    if (live.current) toast.show(message, { variant: "warning" });
  }
  const submit = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (!live.current) return;
      if (!input.trim() || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) {
        throw new Error("请输入不含换行或控制字符的授权内容，最多 4096 个字符");
      }
      const res = await submitCode({ sessionId, code: input.trim(), mode: raw ? "raw" : "url" });
      if (!res.ok) throw new Error(res.error || "授权提交失败");
    },
    onSuccess: () => {
      if (!live.current) return;
      setInput("");
      setSent(true);
      refresh();
    },
    onError: err => warn(err.message),
    retry: false, gcTime: 0,
  });
  const clean = useMutation({
    networkMode: "always",
    mutationFn: () => launch({ url: url ?? undefined }),
    onSuccess: res => {
      if (!live.current) return;
      if (!res.ok) return warn(res.error || "启动纯净浏览器失败");
      setNotice(`已启动 ${res.browserName ?? "纯净浏览器"}（${[res.fingerprintSummary, res.proxyUrl].filter(Boolean).join(" · ")}）`);
    },
    onError: err => warn(err.message),
    retry: false, gcTime: 0,
  });

  return <>
    {url ? <>
      {!native && <SettingsAction
        label="全新纯净浏览器打开（独立临时目录、指纹扩展、代理校验）"
        actionLabel={clean.isPending ? "启动中…" : "纯净浏览器打开"}
        disabled={clean.isPending} onPress={() => clean.mutate()} />}
      <SettingsAction label="标准 OAuth 授权链接" hint={url} actionLabel="复制链接"
        onPress={() => void copyToClipboard(url).then(ok => {
          if (live.current) toast.show(ok ? "已复制授权链接" : "复制失败", { variant: ok ? "success" : "warning" });
        })} />
      {native && <SettingsAction label="通过系统分享面板发送到浏览器" actionLabel="分享链接"
        onPress={() => void Share.share({ message: url }).catch(() => warn("分享失败"))} />}
      {openBrowser && workspaceId ? <SettingsAction label="也可以在 Paseo 内置浏览器中打开"
        actionLabel="在 Paseo 浏览器打开" onPress={() => {
          try {
            openBrowser({ url, workspaceId, serverId: hostId });
            setNotice("已在 Paseo 内置浏览器中打开授权页");
          } catch { warn("打开失败，请复制链接到其他浏览器。"); }
        }} /> : null}
    </> : null}
    {notice ? <SettingsRow label="浏览器" hint={notice} /> : null}
    {sent ? <SettingsRow label="授权已提交，正在等待登录结果…" /> : <>
      {codex && <SettingsAction
        label={raw ? "仅粘贴授权码，不能包含回调网址" : "异机授权请粘贴完整回调链接，系统将校验登录会话"}
        actionLabel={raw ? "改用回调链接" : "手动输入裸码"} disabled={submit.isPending}
        onPress={() => { setInput(""); setRaw(!raw); }} />}
      <SettingsInput key={sessionId + (raw ? "-raw" : "-url")}
        label={raw ? "授权码" : "异机回调 URL（本机自动回调，无需填写）"}
        placeholder={raw ? "将页面显示的授权码粘贴到这里" : "http://127.0.0.1:1455/auth/callback?..."}
        initialValue="" disabled={submit.isPending} onChangeText={setInput} />
      <SettingsAction label={raw ? "提交授权码" : "手动提交回调链接"}
        actionLabel={submit.isPending ? "提交中…" : "提交"}
        disabled={submit.isPending || !input.trim()} onPress={() => submit.mutate()} />
    </>}
  </>;
}

export function CliLoginView(props: PluginScreenProps) {
  return <HostLogin key={props.host.id} {...props} />;
}

function HostLogin({ theme, host, layout, navigation }: PluginScreenProps) {
  const live = useLive();
  const fetchAuth = useRpc(getCliAuthStatus);
  const startLogin = useRpc(startCliLogin);
  const pollLogin = useRpc(pollCliLogin);
  const cancelLogin = useRpc(cancelCliLogin);
  const runLogout = useRpc(logoutCli);
  const launch = useRpc(openCleanBrowser);
  const cache = useQueryClient();
  const toast = useToast();
  const [manualUrl, setManualUrl] = useState("");
  const [lastCleanInfo, setLastCleanInfo] = useState("");
  const [reset, setReset] = useState<Reset>();
  const resetLock = useRef(false);
  const statusQuery = useQuery({
    queryKey: queryKey(host.id, "cli-auth"),
    queryFn: () => fetchAuth({}),
    refetchOnWindowFocus: false, retry: false,
  });

  function warn(message: string) {
    if (live.current) toast.show(message, { variant: "warning" });
  }
  function identityChanged() {
    invalidateUsage(cache, host.id);
    if (live.current) void statusQuery.refetch();
  }
  function finished(session: CliLoginSession) {
    if (session.status === "succeeded") {
      toast.show(`${label(session.target)} 登录成功`, { variant: "success" });
      identityChanged();
    } else if (session.status === "failed") warn(session.error || "登录未完成");
  }
  const poll = (sessionId: string) => pollLogin({ sessionId });
  const codex = useCliTask(host.id, "login", "codex", poll, finished);
  const antigravity = useCliTask(host.id, "login", "antigravity", poll, finished);
  const tasks = { codex, antigravity };
  const start = useMutation({
    networkMode: "always",
    mutationFn: async (target: CliTarget) => {
      const login = tasks[target];
      const session = await login.start(() => startLogin({ target }));
      if (!session?.url || !login.current(session.sessionId)) return;
      const copied = !native && await copyToClipboard(session.url);
      if (!login.current(session.sessionId)) return;
      toast.show(copied ? "已自动复制授权链接，请粘贴到目标浏览器打开" : "已生成授权链接，请复制或分享打开",
        { variant: "success" });
    },
    onError: err => warn(`获取授权链接失败：${err.message}`),
    retry: false, gcTime: 0,
  });

  const cancel = useMutation({
    networkMode: "always",
    mutationFn: async (id: string) => {
      if (!(await cancelLogin({ sessionId: id })).ok) throw new Error("会话已结束或无法取消");
    },
    onError: err => warn(`取消登录失败：${err.message}`),
    onSettled: (_, __, id) => {
      for (const login of Object.values(tasks)) if (login.current(id)) login.retry();
    },
    retry: false,
  });

  const prepare = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (!live.current) return;
      const { hostId, codexHome, codexResetToken } = await fetchAuth({ prepareCodexReset: true, hostId: host.id });
      if (hostId !== host.id || !codexHome || !codexResetToken) throw new Error("未能核实主机或 Codex 专用目录");
      if (live.current) setReset({ hostId, codexHome, codexResetToken });
    },
    onError: err => warn(`重置预检失败：${err.message}`),
    retry: false, gcTime: 0,
  });
  const logout = useMutation({
    networkMode: "always",
    mutationFn: (target: CliTarget) => {
      if (!live.current) throw new Error("当前页面已关闭");
      if (target === "codex" && reset?.hostId !== host.id) throw new Error("请重新预检");
      return runLogout({ target, ...(target === "codex" ? reset : { hostId: host.id }) });
    },
    onSuccess: (res, target) => {
      if (!live.current) return;
      const action = target === "codex" ? "退出并重置" : "退出登录";
      toast.show(`${label(target)} ${action}${res.ok ? "成功" : "未完成"}\n${[res.error, res.output].filter(Boolean).join("\n")}`,
        { variant: res.ok ? "success" : "warning" });
    },
    onError: err => warn(`操作结果待核实：${err.message}。请刷新登录状态。`),
    onSettled: (_, __, target) => {
      resetLock.current = false;
      if (live.current) { setReset(undefined); tasks[target].retry(); }
      identityChanged();
    },
    retry: false, gcTime: 0,
  });

  const clean = useMutation({
    networkMode: "always",
    mutationFn: () => launch({ url: manualUrl.trim() || undefined }),
    onSuccess: res => {
      if (!live.current) return;
      if (!res.ok) return warn(res.error || "启动纯净浏览器失败");
      setLastCleanInfo(`最近启动：${res.browserName ?? "浏览器"}（${[res.fingerprintSummary, res.proxyUrl].filter(Boolean).join(" · ")}）`);
      toast.show("已打开独立纯净浏览器", { variant: "success" });
    },
    onError: err => warn(err.message),
    retry: false,
  });
  const busy = statusQuery.isFetching || start.isPending || prepare.isPending || logout.isPending || cancel.isPending;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{
        alignSelf: "center", width: "100%", maxWidth: 800, padding: layout.compact ? 16 : 24, gap: 16,
      }}>
        <SettingsSection title="CLI 登录管理（获取标准 OAuth 链接，不弹系统浏览器）">
          <SettingsCard>
            <SettingsAction
              label={statusQuery.isError ? "无法读取登录状态" : statusQuery.isFetching ? "正在检测登录状态…" : "授权链接可复制到任意浏览器打开"}
              error={statusQuery.error?.message} actionLabel="刷新状态" disabled={busy}
              onPress={() => void statusQuery.refetch()} />
          </SettingsCard>

          {(["codex", "antigravity"] as const).map(target => {
            const { task, error, id, retry } = tasks[target];
            if (!id && !task && !error) return null;
            return <SettingsSection key={target} title={`当前登录会话：${label(target)}`}>
              <SettingsCard>
                {error && id ? <SettingsAction label="登录状态未知" error={error} actionLabel="恢复查询" onPress={retry} /> :
                  <SettingsRow label={!task ? (error ? "登录任务已失效" : "正在查询登录进度…")
                    : task.status === "pending" ? target === "codex" ? "等待浏览器授权回调（127.0.0.1:1455）…" : "等待粘贴授权码…"
                    : task.status === "succeeded" ? "登录成功" : task.status === "cancelled" ? "已取消" : "登录失败"}
                    hint={task?.output || undefined} error={error || task?.error} />}
                {task?.status === "pending" && !error && <Authorization key={task.sessionId} session={task}
                  refresh={retry} workspaceId={statusQuery.data?.defaultWorkspaceId}
                  openBrowser={navigation?.openBrowser} hostId={host.id} />}
                {id && <SettingsAction label="终止当前流程并释放资源" actionLabel="取消登录"
                  disabled={cancel.isPending} onPress={() => cancel.mutate(id)} />}
              </SettingsCard>
            </SettingsSection>;
          })}

          {statusQuery.data?.items.map(item => (
            <SettingsCard key={item.target}>
              <SettingsAction label={`${item.label}（${item.loggedIn ? "已登录" : "未登录"}）`}
                hint={item.detail} error={item.error}
                actionLabel={start.isPending && start.variables === item.target ? "正在生成…" :
                  item.loggedIn || tasks[item.target].id ? "重新获取链接" : "获取授权链接"}
                disabled={busy} onPress={() => start.mutate(item.target)} />
              {item.target === "codex" ? (
                <SettingsAction label="退出并清除 Codex 账号、本地会话数据库与缓存（仅保留根 config.toml）"
                  actionLabel={prepare.isPending ? "正在预检…" : item.loggedIn ? "退出并彻底重置" : "清理残留痕迹"}
                  disabled={busy} onPress={() => prepare.mutate()} />
              ) : item.loggedIn ? (
                <SettingsAction label="切换账号前可先退出当前登录态" actionLabel="退出登录"
                  disabled={busy} onPress={() => logout.mutate(item.target)} />
              ) : null}
            </SettingsCard>
          ))}
        </SettingsSection>

        {!native && <SettingsSection title="独立纯净浏览器（随时手动打开）">
          <SettingsCard>
            <SettingsInput label="起始网址（可选）" initialValue={manualUrl} onChangeText={setManualUrl}
              placeholder="留空打开空白页，或输入如 chatgpt.com" />
            <SettingsAction label="打开全新纯净浏览器"
              hint={lastCleanInfo || "使用独立临时目录，检查代理可达性并尝试加载指纹扩展。浏览器策略可能限制扩展。"}
              actionLabel={clean.isPending ? "启动中…" : "打开纯净浏览器"}
              disabled={clean.isPending} onPress={() => clean.mutate()} />
          </SettingsCard>
        </SettingsSection>}
      </ScrollView>

      {reset && <Modal title="确认退出并彻底重置 Codex？"
        icon={<Icon name="Trash2" size={18} color={theme.colors.statusDanger} />} open
        onOpenChange={open => { if (!open && !resetLock.current) setReset(undefined); }}>
        <Modal.Content>
          <SettingsCard>
            <SettingsRow label={`主机：${host.label}（${reset.hostId}）`} hint={reset.codexHome} />
            <SettingsRow label="请先备份，删除后无法恢复"
              hint="将退出 Codex，并删除上述目录下除根 config.toml 外的全部内容，包括账号凭据、installation_id、本地会话数据库和缓存。不会清理 Paseo 历史。若文件正被占用，请自行关闭相关程序。" />
            <SettingsAction label="仅对以上主机和目录执行本次重置"
              actionLabel={logout.isPending ? "正在重置…" : "确认重置"} disabled={logout.isPending}
              onPress={() => {
                if (resetLock.current) return;
                resetLock.current = true;
                logout.mutate("codex");
              }} />
          </SettingsCard>
        </Modal.Content>
      </Modal>}
    </View>
  );
}
