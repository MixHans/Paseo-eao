import type { PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { getPaseoClient, openExternalUrl, useHosts, useWorkspaces } from "@getpaseo/plugin/client";
import { Icon, useToast, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import {
  createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode,
} from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { SidebarDevice } from "../shared/sidebar";
import { useLatestAction } from "./sidebar-settings";
import { sidebarPalette, uiFontFamily } from "./sidebar-status";

type PaseoWorkspaceListResult = Awaited<ReturnType<ReturnType<typeof getPaseoClient>["workspaces"]["list"]>>;
type PaseoWorkspace = PaseoWorkspaceListResult["entries"][number];
type PullRequest = NonNullable<NonNullable<PaseoWorkspace["githubRuntime"]>["pullRequest"]>;
type Summary = { state: "passed" | "failed" | "running"; quarters: number };

// 3843–3844. A failed check takes precedence over pending checks. Skipped
// and cancelled checks count as completed for the progress icon.
function summarizeChecks(pr: PullRequest): Summary | null {
  if (pr.checks?.length) {
    let completed = 0;
    for (const { status } of pr.checks) {
      if (status === "failure") return { state: "failed", quarters: 4 };
      if (status === "success" || status === "skipped" || status === "cancelled") completed++;
    }
    const quarters = Math.floor(completed / pr.checks.length * 4);
    return { state: quarters === 4 ? "passed" : "running", quarters };
  }
  switch (pr.checksStatus) {
    case "success": return { state: "passed", quarters: 4 };
    case "failure": return { state: "failed", quarters: 4 };
    case "pending": return { state: "running", quarters: 0 };
    default: return null;
  }
}

function requestHint(workspace: PaseoWorkspace) {
  const pr = workspace.githubRuntime?.pullRequest;
  if (!pr?.url) return null;
  try {
    const url = new URL(pr.url);
    const match = /\/(pull|pulls|merge_requests)\/(\d+)(?:\/|$)/.exec(url.pathname);
    if (!match || !/^https?:$/.test(url.protocol)) return null;
    const state = pr.isMerged || pr.state === "merged" ? "merged" : pr.state === "open" ? "open" : "closed";
    return {
      url: pr.url, number: Number(match[2]), state, checks: summarizeChecks(pr),
      mergeRequest: workspace.forge === "gitlab" || match[1] === "merge_requests",
    } as const;
  } catch {
    return null;
  }
}

function facts(workspace: PaseoWorkspace) {
  let service: { name: string; unhealthy: boolean } | undefined;
  for (const item of workspace.scripts ?? []) {
    if (item.lifecycle !== "running" || (item.type ?? "service") !== "service") continue;
    const unhealthy = item.health === "unhealthy";
    if (!service || unhealthy) service = { name: item.scriptName, unhealthy };
    if (unhealthy) break;
  }
  return {
    // PluginWorkspaceSnapshot only exposes gitRuntime.currentBranch (2244).
    legacyBranch: workspace.gitRuntime?.currentBranch === undefined ? workspace.branch : null,
    project: workspace.projectCustomName,
    waiting: Math.max(0, workspace.waitingOn ?? 0),
    heartbeats: Math.max(0, workspace.heartbeatCount ?? 0),
    request: requestHint(workspace),
    service,
  };
}

type Facts = ReturnType<typeof facts>;

// Snapshots omit scripts, PRs and counts. Keep only those display fields per
// host. Each subscriber reads its own stable entry via useSyncExternalStore.
export function createDirectory() {
  const hosts = new Map<string, Map<string, Facts>>();
  const listeners = new Map<string, Set<() => void>>();
  const key = (host: string, id: string) => JSON.stringify([host, id]);
  function watch(serverId: string, includeBackground: boolean, onError: (error: unknown) => void) {
    const rows = new Map<string, Facts>();
    hosts.set(serverId, rows);
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    let stream: PaseoWorkspaceListResult["subscription"];
    let generation = 0;
    let changed: Set<string> | undefined;
    const filter = { includeBackground };
    function publish(id: string, row?: Facts) {
      const previous = rows.get(id);
      if (previous === row || previous && row && JSON.stringify(previous) === JSON.stringify(row)) return;
      if (row) rows.set(id, row);
      else rows.delete(id);
      listeners.get(key(serverId, id))?.forEach(notify => notify());
    }
    function clear() {
      for (const id of rows.keys()) publish(id);
    }
    function failed(error: unknown) {
      if (stopped) return;
      generation++;
      changed = undefined;
      clear();
      onError(error);
    }
    async function load() {
      const { workspaces } = getPaseoClient(serverId);
      const first = await workspaces.list({ filter, page: { limit: 200 }, subscribe: {} });
      stream = first.subscription;
      if (stopped) return stream.release();
      // Owned subscriptions replay their snapshot and any buffered deltas on
      // subscribe. A reconnect starts a new generation, including pagination.
      unsubscribe = stream.subscribe({
        snapshot(snapshot) {
          if (stopped) return;
          const current = ++generation;
          const live = changed = new Set<string>();
          const missing = new Set(rows.keys());
          void (async () => {
            let page: PaseoWorkspaceListResult = snapshot;
            const cursors = new Set<string>();
            while (!stopped && generation === current) {
              for (const row of page.entries) {
                missing.delete(row.id);
                if (!live.has(row.id)) publish(row.id, facts(row));
              }
              const cursor = page.pageInfo.nextCursor;
              if (!cursor || page.pageInfo.hasMore === false) {
                for (const id of missing) if (!live.has(id)) publish(id);
                changed = undefined;
                return;
              }
              if (cursors.has(cursor)) throw new Error("工作区分页游标重复");
              cursors.add(cursor);
              page = await workspaces.list({ filter, page: { limit: 200, cursor } });
            }
          })().catch(error => { if (generation === current) failed(error); });
        },
        update(message) {
          if (stopped || message.type !== "workspace_update") return;
          const update = message.payload;
          const id = update.kind === "upsert" ? update.workspace.id : update.id;
          changed?.add(id);
          publish(id, update.kind === "upsert" ? facts(update.workspace) : undefined);
        },
        error: failed,
      });
    }
    void load().catch(failed);
    return () => {
      stopped = true;
      unsubscribe?.();
      void stream?.release().catch(error => console.warn("无法释放侧边栏工作区订阅", error));
      if (hosts.get(serverId) === rows) {
        hosts.delete(serverId);
        clear();
      }
    };
  }

  return {
    watch,
    read: (workspace: PluginWorkspaceSnapshot) => hosts.get(workspace.hostId)?.get(workspace.id),
    subscribe(hostId: string, id: string, listener: () => void) {
      const identity = key(hostId, id);
      const set = listeners.get(identity) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(identity, set);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(identity);
      };
    },
  };
}

type Directory = ReturnType<typeof createDirectory>;
type Options = Pick<SidebarDevice, "rowItems" | "checksDisplay"> & {
  groupMode: SidebarDevice["groupMode"];
  titleSource: SidebarDevice["titleSource"];
  theme: PluginTheme;
  touch: boolean;
};
const Context = createContext<(Options & {
  directory: Directory;
  hostLabels: ReadonlyMap<string, string>;
}) | null>(null);

function HostFeed({ directory, serverId, background }: { directory: Directory; serverId: string; background: boolean }) {
  const toast = useToast();
  const onError = useLatestAction((error: unknown) => {
    toast.show("无法读取工作区详情，部分侧栏信息暂不可用，" + String(error), { variant: "warning" });
  });
  useEffect(() => directory.watch(serverId, background, onError), [directory, serverId, background, onError]);
  return null;
}

export function SidebarMetaProvider({
  theme, rowItems, checksDisplay, groupMode, titleSource, touch, visibleHostIds, showBackground, children,
}: Options & { visibleHostIds: ReadonlySet<string>; showBackground: boolean; children: ReactNode }) {
  const [directory] = useState(createDirectory);
  const hosts = useHosts();
  const value = useMemo(() => {
    // PluginHostSummary exposes the host name but not its custom appearance.
    const visible = visibleHostIds;
    const hostLabels = new Map<string, string>();
    if (rowItems.host && visible.size >= 2) {
      for (const host of hosts) {
        if (visible.has(host.serverId)) hostLabels.set(host.serverId, host.label.trim() || host.serverId);
      }
    }
    return { theme, rowItems, checksDisplay, groupMode, titleSource, touch, directory, hostLabels };
  }, [theme, rowItems, checksDisplay, groupMode, titleSource, touch, directory, hosts, visibleHostIds]);
  const live = rowItems.waitingCount || rowItems.heartbeats || rowItems.services || rowItems.changeRequest ||
    checksDisplay !== "none" || (rowItems.project && groupMode !== "project");
  // A modern snapshot already carries its branch. Only ask for the legacy
  // fallback on hosts where a visible workspace could actually use it.
  const legacy = useWorkspaces({ where: w => !live && (titleSource === "branch" || rowItems.branch) &&
    w.branch == null && w.archivingAt == null && (showBackground || !w.background) && visibleHostIds.has(w.hostId) });
  const legacyHosts = useMemo(() => new Set(legacy.map(row => row.hostId)), [legacy]);
  return (
    <Context.Provider value={value}>
      {hosts.map(h => h.status === "online" && visibleHostIds.has(h.serverId) && (live || legacyHosts.has(h.serverId))
        ? <HostFeed key={h.serverId} serverId={h.serverId} directory={directory} background={showBackground} /> : null)}
      {children}
    </Context.Provider>
  );
}

function useMetadata<T>(workspace: PluginWorkspaceSnapshot | null, select: (row: Facts) => T) {
  const { directory } = useContext(Context)!;
  const host = workspace?.hostId, id = workspace?.id;
  const subscribe = useCallback((listener: () => void) =>
    host && id ? directory.subscribe(host, id, listener) : () => {}, [directory, host, id]);
  return useSyncExternalStore(subscribe, () => {
    const row = workspace && directory.read(workspace);
    return row ? select(row) : undefined;
  }, () => undefined);
}

function useFacts(workspace: PluginWorkspaceSnapshot) {
  return { ...useContext(Context)!, row: useMetadata(workspace, row => row) };
}

function branchName(name?: string | null) {
  const trimmed = name?.trim();
  return trimmed && trimmed !== "HEAD" ? trimmed : null;
}

export function useWorkspaceBranch(workspace: PluginWorkspaceSnapshot | null) {
  const legacy = useMetadata(workspace?.branch == null ? workspace : null, row => row.legacyBranch);
  return branchName(workspace?.branch ?? legacy);
}

// WaitingRingIcon in module 3163 uses r=size*5/12 on title badges.
const dash = 5 * Math.PI / 8;
const waitingIcon = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" stroke="currentColor" fill="none" stroke-width="1.5" stroke-dasharray="${dash} ${dash}" transform="rotate(-101.25 6 6)"/></svg>`,
};
type RowProps = { workspace: PluginWorkspaceSnapshot };

export function RowBadges({ workspace }: RowProps) {
  const { rowItems, row } = useFacts(workspace);
  const waiting = rowItems.waitingCount ? row?.waiting : 0;
  const hearts = rowItems.heartbeats ? row?.heartbeats : 0;
  if (!waiting && !hearts) return null;
  return (
    <View style={styles.badges}>
      {!!waiting && <WorkspaceRowBadge icon={waitingIcon} label={String(waiting)} tone="info"
        accessibilityLabel={`等待数量 ${waiting}`} />}
      {!!hearts && <WorkspaceRowBadge icon="HeartPulse" label={String(hearts)} tone="muted"
        accessibilityLabel={`${hearts} 个心跳`} />}
    </View>
  );
}

function Request({ request, theme, interactive }: {
  request: NonNullable<Facts["request"]>; theme: PluginTheme; interactive: boolean;
}) {
  const toast = useToast();
  const { colors, fontSize } = theme;
  const { state, number, mergeRequest } = request;
  const icon = state === "open" ? "GitPullRequest" : state === "merged" ? "GitMerge" : "GitPullRequestClosed";
  const color = state === "open" ? colors.statusSuccess : state === "closed" ? colors.statusDanger
    : sidebarPalette(theme).dark ? "#a890d5" : "#7347af";
  return (
    <Pressable
      disabled={!interactive}
      pointerEvents={interactive ? "auto" : "none"}
      accessibilityRole="link"
      accessibilityLabel={mergeRequest ? `合并请求 !${number}` : `拉取请求 #${number}`}
      hitSlop={4}
      onPressIn={e => e.stopPropagation()}
      onPress={e => {
        e.stopPropagation();
        void openExternalUrl(request.url).catch(() => toast.error("无法打开请求链接"));
      }}
      style={({ pressed }) => [styles.item, pressed && { opacity: 0.82 }]}
    >
      {({ hovered }: { hovered?: boolean; pressed: boolean }) => (
        <>
          <Icon name={hovered ? "ExternalLink" : icon} size={12} color={hovered ? colors.foreground : color} />
          <Text numberOfLines={1} style={{
            fontFamily: uiFontFamily, fontWeight: "normal", lineHeight: 16, fontSize: fontSize?.sm ?? 12,
            color: hovered ? colors.foreground : colors.foregroundMuted,
          }}>
            {number}{state === "merged" ? " 已合并" : state === "closed" ? " 已关闭" : ""}
          </Text>
        </>
      )}
    </Pressable>
  );
}

// 3846–3847 render pending checks as a circle filled in quarter increments.
function checkIcon({ state, quarters }: Summary, touch: boolean) {
  const stroke = touch ? 1.75 : 1.5;
  const end = ["", "19 12", "12 19", "5 12"][quarters];
  const mark = state === "running"
    ? end ? `<path fill="currentColor" stroke="none" d="M12 12 L12 5 A7 7 0 ${quarters > 2 ? 1 : 0} 1 ${end} Z"/>` : ""
    : `<path d="${state === "passed" ? "M8 12.5 L11 15.5 L16.5 9" : "M8.5 8.5 L15.5 15.5 M15.5 8.5 L8.5 15.5"}"/>`;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" fill="none"><circle cx="12" cy="12" r="${12 - stroke / 2}"/>${mark}</svg>`,
  };
}

function fallbackProjectName(id: string | null) {
  if (!id) return null;
  const remote = "remote:github.com/";
  if (id.startsWith(remote)) return id.slice(remote.length) || id;
  return id.split(/[\\/]/).filter(Boolean).at(-1) || id;
}

export function RowMeta({ workspace, interactive = true }: RowProps & { interactive?: boolean }) {
  const { theme, touch, rowItems, groupMode, checksDisplay, hostLabels, row } = useFacts(workspace);
  const branch = rowItems.branch && branchName(workspace.branch ?? row?.legacyBranch);
  const project = rowItems.project && groupMode !== "project" &&
    (row?.project ?? workspace.projectDisplayName ?? fallbackProjectName(workspace.projectId));
  const host = hostLabels.get(workspace.hostId);
  const request = rowItems.changeRequest && row?.request;
  const checks = checksDisplay !== "none" && row?.request?.checks;
  const service = rowItems.services && row?.service;
  if (!branch && !project && !host && !request && !checks && !service) return null;
  const { foregroundMuted, statusSuccess, statusDanger, statusWarning } = theme.colors;
  const label = { fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, lineHeight: 16, flexShrink: 1 };
  const item = (icon: string, name: string, color = foregroundMuted, accessibilityLabel?: string) => (
    <View style={[styles.item, icon === "Server" ? styles.host : styles.identity]} accessibilityLabel={accessibilityLabel}>
      <Icon name={icon} color={color} size={12} />
      <Text numberOfLines={1} style={[label, { color }]}>{name}</Text>
    </View>
  );
  const checkLabel = checks && { passed: "通过", failed: "失败", running: "运行中" }[checks.state];
  const checkColor = checks && checks.state === "passed" ? statusSuccess
    : checks && checks.state === "failed" ? statusDanger : statusWarning;
  return (
    <View style={styles.line}>
      {!!branch && item("GitBranch", branch)}
      {!!project && item("Folder", project)}
      {!!host && item("Server", host)}
      {!!request && <Request request={request} theme={theme} interactive={interactive} />}
      {!!checks && (
        <View style={styles.item} accessibilityLabel={`检查${checkLabel}`}>
          <Icon icon={checkIcon(checks, touch)} size={12} color={checkColor} />
          {checksDisplay === "iconAndText" && <Text style={[label, { color: checkColor }]}>{checkLabel}</Text>}
        </View>
      )}
      {!!service && item("Globe", service.name, service.unhealthy ? statusDanger : statusSuccess,
        `服务 ${service.name} ${service.unhealthy ? "异常" : "运行中"}`)}
    </View>
  );
}

const styles = StyleSheet.create({
  badges: { height: 20, flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  line: { flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0, overflow: "hidden" },
  item: { flexDirection: "row", alignItems: "center", gap: 3, minWidth: 0, flexShrink: 0 },
  identity: { flexShrink: 1 },
  host: { minWidth: 12, flexShrink: 100 },
});
