import type { WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useHosts, usePaseo, useProject, useProjects, useRpc, useWorkspace, useWorkspaces,
  type PluginSidebarViewProps, type ProjectRef, type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  copyText, Icon, ProjectIcon, ScrollView, useToast,
} from "@getpaseo/plugin/client/ui";
import {
  useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from "react";
import {
  Animated, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View,
} from "react-native";
import {
  activityIndex, composeOrder, orderRows, readStamp, resolveSort,
  sidebarQueries, STATUS, STATUS_ORDER, UNGROUPED_KEY, visibleRows, workspaceClipboardPath,
} from "./sidebar-model";
import { openWorkspaceFolder, sameWorkspaceDirectory, setWorkspaceReadState } from "../shared/sidebar";
import { PreferencesMenu, SidebarMenu, type Anchor, type MenuItems } from "./sidebar-menu";
import { SidebarMetaProvider } from "./sidebar-meta";
import { DragMode, Interaction, UI, useUI, type Hit, type Menu, type SidebarUI, type Target } from "./sidebar-context";
import { WorkspaceRow, useDragItem, type Drag } from "./sidebar-row";
import { ArchiveDialog, RenameDialog } from "./sidebar-dialogs";
import { useLatestAction, useSidebarSettings, type SidebarSettings } from "./sidebar-settings";
import { useNativeDragHost, useNativeDragList, type DragListOptions } from "./sidebar-native-drag";
import { sidebarPalette, StatusMark, uiFontFamily, type Palette } from "./sidebar-status";
import { folderHostId, openInFileManager, projectIconInitial, touchBrowser, useProjectDrag } from "./web";

const WEB = Platform.OS === "web";
const DragSection = WEB ? View : Animated.View;
const projectIconRef = (ref: View | null) => projectIconInitial(ref, uiFontFamily, 9);
const PROJECTS_QUERY = { orderBy: "displayName" } as const;
const EMPTY: readonly WorkspaceRef[] = [];

function GroupLink({ title, onPress, plus }: { title: string; onPress: () => void; plus?: boolean }) {
  const { theme, touch, palette } = useUI();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress}
      style={({ pressed, hovered }: Hit) => [styles.header, {
        height: touch ? 36 : 24, gap: 4,
        backgroundColor: pressed ? palette.selected : hovered ? palette.hover : "transparent",
      }]}
    >
      {({ hovered, pressed }: Hit) => {
        const color = hovered || pressed ? theme.colors.foreground : theme.colors.foregroundMuted;
        return (
          <>
            {plus && <Icon name="Plus" size={touch ? 14 : 12} color={color} />}
            <Text style={{ color, fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "normal" }}>{title}</Text>
          </>
        );
      }}
    </Pressable>
  );
}

type ListOptions = DragListOptions & { palette: Palette; border: string; scope?: "project" | "workspace" };
function useWebList({ keys, enabled, move, palette, border, scope }: ListOptions): Drag {
  const web = useProjectDrag(keys, enabled, move, palette.selected, border, palette.dark, scope);
  return useMemo(() => ({ web }), [web]);
}
function useNativeList(options: ListOptions): Drag {
  const native = useNativeDragList(options);
  return useMemo(() => ({ native }), [native]);
}
const useDragList = WEB ? useWebList : useNativeList;

type GroupProps = {
  pins: readonly WorkspaceRef[];
  rows: readonly WorkspaceRef[];
  active?: string;
  activity: ReadonlyMap<string, WorkspaceIndicator>;
  collapsed: boolean;
  onToggle: () => void;
  drag: Drag;
  bucket?: WorkspaceIndicator;
};

function ProjectSection({ project, ...props }: GroupProps & { project: ProjectRef }) {
  const name = useProject(project, p => p.displayName);
  if (name == null) return null;
  return <Group {...props} project={project} name={name || "未命名项目"} />;
}

function Group({ project, name, pins, rows, active, activity, collapsed, onToggle, drag, bucket }:
  GroupProps & { project?: ProjectRef; name: string }) {
  const { theme, openProject, touch, palette, settings } = useUI();
  const { dragEnabled, dragHost } = useContext(DragMode);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [plusFocused, setPlusFocused] = useState(false);
  const item = useDragItem(drag, project?.key);

  const groupKey = project?.key ?? UNGROUPED_KEY;
  const pinOrder = settings.pinnedOrderByProject[groupKey];
  const rowOrder = settings.workspaceOrderByProject[groupKey];
  const sortedPins = useMemo(() => orderRows(pins, pinOrder), [pins, pinOrder]);
  const options = { dragHost, palette, border: theme.colors.border, scope: "workspace" as const };
  const pinDrag = useDragList({
    ...options, keys: sortedPins.map(r => r.key), enabled: dragEnabled,
    move: change => settings.moveWorkspace("pinnedOrderByProject", groupKey, pins, change),
  });
  const manual = !bucket && resolveSort(settings) === "manual";
  const sorted = useMemo(() => manual ? orderRows(rows, rowOrder) : rows, [manual, rows, rowOrder]);
  const { leading, items, hidden, badge } = useMemo(() => visibleRows(sorted, activity, active, collapsed, expanded),
    [sorted, activity, active, collapsed, expanded]);
  const rowDrag = useDragList({
    ...options, keys: items.map(r => r.key), enabled: dragEnabled && manual && !collapsed,
    move: change => settings.moveWorkspace("workspaceOrderByProject", groupKey, rows, change),
  });
  const size = touch ? 20 : 16;
  const badgeSize = badge === "running" || badge === "waiting" ? 14 : 12;
  const badgeOffset = 2 - badgeSize / 2;
  const showPlus = touch || hovered || focused || plusFocused;
  const chevron = <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={14}
    color={touch ? palette.tertiary : theme.colors.foregroundMuted} />;
  const newWorkspace = () => { if (project) openProject(project); };
  const row = (ref: WorkspaceRef, rowDrag?: Drag) =>
    <WorkspaceRow key={ref.key} reference={ref} selected={active === ref.key} drag={rowDrag} />;

  return (
    <DragSection ref={item.section} collapsable={false} onLayout={item.onLayout}
      style={item.style ? [{ paddingBottom: 14 }, item.style] : { paddingBottom: 14 }}>
      <View
        onPointerEnter={e => { if (e.nativeEvent.pointerType === "mouse") setHovered(true); }}
        onPointerLeave={() => setHovered(false)}
        style={{ marginBottom: 2, borderRadius: 8,
          backgroundColor: item.lifted ? palette.selected : hovered ? palette.hover : "transparent" }}
      >
        <Pressable
          ref={item.handle} {...item.press}
          delayLongPress={250}
          onLongPress={!WEB ? () => {} : undefined}
          accessibilityRole="button" accessibilityState={{ expanded: !collapsed }}
          accessibilityLabel={name + (collapsed ? "，展开" : "，收起") + (bucket ? "分组" : "项目")}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onPress={() => { if (!item.suppressClick()) onToggle(); }}
          style={({ pressed }) => [styles.header, { minHeight: touch ? 44 : 30, marginBottom: 0 },
            pressed && { backgroundColor: palette.selected }]}
        >
          <View pointerEvents="none" style={[styles.center, { width: size, height: 20 }]}>
            <View ref={project && !bucket ? projectIconRef : undefined} style={{ width: size, height: size }}>
              {bucket ? <StatusMark palette={palette} indicator={bucket} touch={touch} /> : project
                ? <ProjectIcon project={project} displayName={name} size={size} />
                : <Icon name="Folder" color={theme.colors.foregroundMuted} size={size} />}
              {badge && !bucket && (
                <View style={[styles.center, {
                  position: "absolute", right: badgeOffset, bottom: badgeOffset,
                  width: badgeSize, height: badgeSize, borderRadius: badgeSize / 2,
                  backgroundColor: hovered ? palette.hover : palette.surface,
                }]}>
                  <StatusMark palette={palette} indicator={badge} touch={touch} />
                </View>
              )}
            </View>
          </View>
          <Text numberOfLines={1} style={{
            flexShrink: 1, minWidth: 0, fontFamily: uiFontFamily, fontWeight: "500", fontSize: 13, lineHeight: 16,
            color: theme.colors.foregroundMuted,
          }}>{name}</Text>
          {touch ? (
            <>
              <View style={{ transform: [{ translateY: 1 }] }}>{chevron}</View>
              {project && <View style={{ width: 24 }} />}
            </>
          ) : (
            <View style={{ marginLeft: "auto", marginRight: -5, paddingLeft: project ? 26 : 0 }}>
              {chevron}
            </View>
          )}
        </Pressable>
        {project && (
          <Pressable accessibilityRole="button" accessibilityLabel={"在 " + name + " 新建工作区"}
            pointerEvents={showPlus ? "auto" : "none"}
            onFocus={() => setPlusFocused(true)} onBlur={() => setPlusFocused(false)}
            onPress={newWorkspace}
            style={[styles.center, {
              position: "absolute", top: touch ? 0 : 3, right: touch ? -8 : 23,
              width: touch ? 44 : 24, height: touch ? 44 : 24, opacity: showPlus ? 1 : 0,
            }]}
          >
            {({ hovered: over, pressed }: Hit) => (
              <View style={[styles.center, {
                width: touch ? 28 : 24, height: touch ? 28 : 24, borderRadius: 6,
                backgroundColor: over || pressed ? palette.hover : "transparent",
              }]}>
                <Icon name="Plus" size={15}
                  color={over || pressed ? theme.colors.foreground : theme.colors.foregroundMuted} />
              </View>
            )}
          </Pressable>
        )}
      </View>
      {sortedPins.length > 0 && (
        <View ref={pinDrag.web?.root} collapsable={false}>
          {sortedPins.map(ref => row(ref, pinDrag))}
        </View>
      )}
      {pins.length > 0 && items.length > 0 && (
        <View style={{ height: 1, marginHorizontal: 8, marginVertical: 4, backgroundColor: theme.colors.border }} />
      )}
      {leading && row(leading)}
      <View ref={rowDrag.web?.root} collapsable={false}>
        {/* Native keeps measuring while disabled. Switching to manual may not trigger a new layout. */}
        {items.map(ref => row(ref, !WEB || (manual && !collapsed) ? rowDrag : undefined))}
      </View>
      {hidden > 0 && (
        <GroupLink title={expanded ? "收起" : "再显示 " + hidden + " 个"} onPress={() => setExpanded(!expanded)} />
      )}
      {project && !collapsed && rows.length + pins.length === 0 && (
        <GroupLink title="新建工作区" plus onPress={newWorkspace} />
      )}
    </DragSection>
  );
}

function WorkspacesHeader({ collapsed, toggle, filter, pinned }: {
  collapsed: boolean; toggle: () => void; filter?: (anchor: Anchor) => void; pinned?: boolean;
}) {
  const { theme, palette, touch } = useUI();
  const [over, setOver] = useState(false);
  const trigger = useRef<View>(null);
  const title = pinned ? "置顶" : "工作区";
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", paddingTop: touch ? 16 : 8,
      paddingBottom: touch ? 4 : 8, paddingLeft: 8, paddingRight: 12, marginBottom: touch ? 0 : 6,
    }}>
      <Pressable accessibilityRole="button" accessibilityLabel={title}
        accessibilityState={{ expanded: !collapsed }} hitSlop={touch ? 12 : 6}
        onHoverIn={() => setOver(true)} onHoverOut={() => setOver(false)} onPress={toggle}
        style={{ flex: 1, flexDirection: "row", alignItems: "center", height: 16, gap: 8 }}
      >
        <Text style={{
          color: over && !touch ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, lineHeight: 16, fontWeight: "normal",
        }}>{title}</Text>
        {(over || touch) && (
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={touch ? 14 : 12} color={palette.tertiary} />
        )}
      </Pressable>
      {filter && <Pressable ref={trigger} accessibilityRole="button" accessibilityLabel="显示偏好"
        onPress={e => {
          if (touch || !trigger.current) return filter({ x: e.nativeEvent.pageX, y: e.nativeEvent.pageY });
          trigger.current.measureInWindow((x, y, w, h) => filter({ x: x + w, y: y + h + 4 }));
        }}
        style={[styles.center, touch
          ? { width: 44, height: 40, marginTop: -20, marginBottom: -4, paddingTop: 16, marginRight: -20 }
          : { width: 28, height: 28, marginVertical: -6, marginRight: -12 }]}
      >
        {({ hovered }: Hit) => (
          <View style={[styles.center, {
            height: 28, width: 28, borderRadius: 6,
            backgroundColor: hovered ? palette.hover : "transparent",
          }]}>
            <Icon name="Settings2" size={14} color={theme.colors.foregroundMuted} />
          </View>
        )}
      </Pressable>}
    </View>
  );
}

function FlatRows({ rows, active, activity, pinned, collapsed = false }: {
  rows: readonly WorkspaceRef[]; active?: string; activity: GroupProps["activity"]; pinned?: boolean; collapsed?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { items, hidden, leading } = useMemo(() => visibleRows(rows, activity, active, collapsed, expanded, pinned),
    [rows, activity, active, collapsed, expanded, pinned]);
  return <View style={{ paddingBottom: 14 }}>
    {leading && <WorkspaceRow reference={leading} selected />}
    {items.map(ref => <WorkspaceRow key={ref.key} reference={ref} selected={active === ref.key} />)}
    {hidden > 0 && <GroupLink title={expanded ? "收起" : "再显示 " + hidden + " 个"}
      onPress={() => setExpanded(!expanded)} />}
  </View>;
}

function SelectionBar({ count, exit, archive }: { count: number; exit: () => void; archive: () => void }) {
  const { theme: { colors, fontSize }, touch } = useUI();
  return <View style={{ flexDirection: "row", alignItems: "center", padding: 8, gap: 8,
    backgroundColor: colors.surface1, borderTopWidth: 1, borderTopColor: colors.border }}>
    <Text numberOfLines={1} style={{ flex: 1, fontFamily: uiFontFamily, color: colors.foreground, fontSize: fontSize?.base ?? 14 }}>已选择 {count} 项</Text>
    <Pressable accessibilityLabel="批量归档" accessibilityRole="button" disabled={!count} onPress={archive}
      style={[styles.center, { minHeight: touch ? 44 : 28, flexDirection: "row", gap: 4, paddingHorizontal: 6 }]}>
      <Icon name="Archive" color={count ? colors.foreground : colors.foregroundMuted} size={14} />
      <Text style={{ fontFamily: uiFontFamily, color: count ? colors.foreground : colors.foregroundMuted, fontSize: fontSize?.base ?? 14 }}>归档</Text>
    </Pressable>
    <Pressable accessibilityLabel="退出选择" accessibilityRole="button" onPress={exit}
      style={[styles.center, { minHeight: touch ? 44 : 28, paddingHorizontal: 4 }]}>
      <Text style={{ fontFamily: uiFontFamily, color: colors.foreground, fontSize: fontSize?.base ?? 14 }}>退出选择</Text>
    </Pressable>
  </View>;
}

type Groups = readonly { key: string; items: readonly WorkspaceRef[] }[];
function indexGroups(groups: Groups, projects: ReadonlyMap<string, ProjectRef>) {
  const byProject = new Map<string, readonly WorkspaceRef[]>();
  const others: WorkspaceRef[] = [];
  for (const group of groups) {
    if (projects.has(group.key)) byProject.set(group.key, group.items);
    else others.push(...group.items);
  }
  byProject.set(UNGROUPED_KEY, others);
  return byProject;
}

function usePinAction(pins: Groups, rows: Groups, releasePin: (key: string) => void) {
  const paseo = usePaseo();
  const toast = useToast();
  type Lock = { target: boolean; timer: ReturnType<typeof setTimeout> };
  const pending = useRef(new Map<string, Lock>());
  const unlock = useCallback((key: string, lock: Lock) => {
    if (pending.current.get(key) !== lock) return;
    clearTimeout(lock.timer);
    pending.current.delete(key);
  }, []);
  useEffect(() => () => {
    for (const lock of pending.current.values()) clearTimeout(lock.timer);
    pending.current.clear();
  }, []);
  useEffect(() => {
    for (const [key, lock] of pending.current) {
      const groups = lock.target ? pins : rows;
      if (groups.some(group => group.items.some(item => item.key === key))) unlock(key, lock);
    }
  }, [pins, rows, unlock]);
  return async ({ reference, isPinned }: Target) => {
    const key = reference.key;
    if (pending.current.has(key)) {
      toast.show("正在等待主机更新置顶状态", { variant: "info" });
      return;
    }
    const lock: Lock = { target: !isPinned, timer: setTimeout(() => {
      unlock(key, lock);
      toast.show("主机尚未返回新的置顶状态，请检查连接后重试", { variant: "warning" });
    }, 10000) };
    pending.current.set(key, lock);
    try {
      const result = await paseo.workspaces.ref(reference).setPinned(lock.target);
      if ((result.pinnedAt != null) !== lock.target) throw new Error("主机未确认更改");
      if (!lock.target) releasePin(key);
    } catch (error) {
      if (pending.current.get(key) !== lock) return;
      unlock(key, lock);
      toast.show("更新置顶状态失败，" + String(error), { variant: "warning" });
    }
  };
}

// The public plugin API has no attention methods. The server uses the 0.22.3
// Node client. Keep device overrides while offline or on another installation.
function useReadState(settings: SidebarSettings, active: WorkspaceRef | null) {
  const rpc = useRpc(setWorkspaceReadState);
  const toast = useToast();
  type Pending = { stamp: string; work: Promise<Awaited<ReturnType<typeof rpc>> | undefined> };
  type Settled = { sourceStamp: string; changed: NonNullable<Awaited<ReturnType<typeof rpc>>["changed"]> };
  const pending = useRef(new Map<string, Pending>());
  const settled = useRef(new Map<string, Settled>());
  const previous = useRef(active?.key);
  // Retire old events on the next edit without causing a settings write on every status push.
  const stale = useWorkspaces({ where: w => {
    const stamp = settings.read[w.ref.key] ?? settings.unread[w.ref.key];
    return stamp != null && stamp !== readStamp(w);
  } });
  const current = useWorkspace(active ?? "", w => ({
    stamp: readStamp(w), indicator: w.indicator, status: w.status, statusEnteredAt: w.statusEnteredAt, lastPromptAt: w.lastPromptAt,
  }));
  const mark = useCallback((reference: WorkspaceRef, event: Pick<Target, "status" | "statusEnteredAt" | "lastPromptAt" | "stamp">,
    unread: boolean, manual: boolean) => {
    const { key, hostId, id: workspaceId } = reference;
    const { stamp, status, statusEnteredAt } = event;
    settings.mark(key, stamp, unread ? "unread" : settings.unread[key] === stamp ? "clear" : "read", stale);
    // Serialize quick unread → open clicks, including clicks made before the
    // host has published its attention update.
    const prior = pending.current.get(key);
    const cached = settled.current.get(key);
    if (cached && cached.sourceStamp !== stamp) settled.current.delete(key);
    if (!manual && !prior && settings.unread[key] !== stamp) return;
    const work = (async () => {
      try {
        const ack = await prior?.work;
        const expected = (prior?.stamp === stamp ? ack?.changed : undefined) ??
          (cached?.sourceStamp === stamp ? cached.changed : undefined) ??
          { expectedStatus: status, expectedStatusEnteredAt: statusEnteredAt, expectedLastUserMessageAt: event.lastPromptAt };
        const res = await rpc({ hostId, workspaceId, unread, ...expected });
        if (res?.changed) settled.current.set(key, { sourceStamp: stamp, changed: res.changed });
        return res;
      } catch (error) {
        toast.show("已读状态暂存于本机，主机同步失败，" + String(error), { variant: "warning" });
      }
    })();
    pending.current.set(key, { stamp, work });
    void work.finally(() => { if (pending.current.get(key)?.work === work) pending.current.delete(key); });
  }, [rpc, settings.mark, settings.unread, stale, toast]);
  useEffect(() => {
    if (previous.current === active?.key) return;
    if (active && (!current || !settings.deviceReady)) return;
    previous.current = active?.key;
    if (active && current && (settings.unread[active.key] === current.stamp || current.indicator === "attention")) {
      mark(active, current, false, false);
    }
  }, [active, current, settings.deviceReady, settings.unread, mark]);
  return mark;
}

function useFolderHost(menu: Menu | null) {
  const paseo = usePaseo();
  const hosts = useHosts();
  const toast = useToast();
  const [probe, setProbe] = useState<{ api: typeof paseo; id?: string; until: number }>();
  const online = hosts.some(h => h.status === "online" && h.serverId === menu?.reference.hostId);
  const failed = useLatestAction((error: unknown) =>
    toast.show("无法确认文件管理器所在主机，" + String(error), { variant: "warning" }));
  useEffect(() => {
    if (!online || !menu?.directory.trim() || (probe?.api === paseo && probe.until > Date.now())) return;
    let alive = true;
    void folderHostId(async () => (await paseo.hosts.list()).self.serverId).then(id => {
      if (alive) setProbe({ api: paseo, id, until: Date.now() + 30000 });
    }).catch(error => {
      if (alive) {
        setProbe(undefined);
        failed(error);
      }
    });
    return () => { alive = false; };
  }, [menu, online, paseo, failed, probe]);
  return online && probe?.api === paseo && probe.until > Date.now() ? probe.id : undefined;
}

export function ProjectPinnedSidebarView({ active, navigation, theme, layout }: PluginSidebarViewProps) {
  const toast = useToast();
  const paseo = usePaseo();
  const hosts = useHosts();
  const openFolder = useRpc(openWorkspaceFolder);
  const { width } = useWindowDimensions();
  const touch = !WEB || layout.compact || touchBrowser();
  const palette = useMemo(() => sidebarPalette(theme), [theme]);
  const raw = useProjects(PROJECTS_QUERY);
  const online = useMemo(() => raw.map(p => p.key), [raw]);
  const lookup = useMemo(() => new Map(raw.map(p => [p.key, p])), [raw]);
  const settings = useSidebarSettings(online);
  const { groupMode, projectOrder, collapsedProjectKeys, selectedProjectKeys, hostReady, move } = settings;
  const mark = useReadState(settings, active.workspace);
  const projectMode = groupMode === "project";
  const hostIds = useMemo(() => new Set(settings.selectedHostIds.filter(id => hosts.some(h => h.serverId === id))),
    [settings.selectedHostIds, hosts]);
  const projects = useMemo(() => composeOrder(projectOrder, online)
    .filter(key => !hostIds.size || hostIds.has(lookup.get(key)!.hostId)), [projectOrder, online, hostIds, lookup]);
  const selected = useMemo(() => new Set(selectedProjectKeys.filter(key => projects.includes(key))),
    [selectedProjectKeys, projects]);
  const filtered = selected.size > 0 || hostIds.size > 0;
  const visible = useMemo(() => !selected.size ? projects : projects.filter(key => selected.has(key)),
    [projects, selected]);
  const collapsed = useMemo(() => new Set(collapsedProjectKeys), [collapsedProjectKeys]);
  const queries = useMemo(() => sidebarQueries(settings, selected, hostIds), [settings, selected, hostIds]);
  const pins = useWorkspaces(queries.pins);
  const rows = useWorkspaces(queries.rows);
  const statuses = useWorkspaces(queries.activity);
  const activity = useMemo(() => activityIndex(statuses), [statuses]);
  const pinned = useMemo(() => indexGroups(pins, lookup), [pins, lookup]);
  const ordinary = useMemo(() => projectMode ? indexGroups(rows, lookup)
    : new Map(rows.map(group => [group.key, group.items])), [rows, lookup, projectMode]);
  const togglePin = usePinAction(pins, rows, settings.releasePin);
  const folded = settings.collapsedSections.includes("workspaces");
  const [filter, setFilter] = useState<Anchor | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const folderHost = useFolderHost(menu);
  const [selection, setSelection] = useState<Map<string, Target> | null>(null);
  const [rename, setRename] = useState<Target | null>(null);
  const [archive, setArchive] = useState<Target[] | null>(null);
  const [warning, setWarning] = useState("");
  const [archiving, setArchiving] = useState(false);
  const [renamingModal, setRenamingModal] = useState(false);
  const archivingRef = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const renamingKeysRef = useRef(new Set<string>());
  const inline = WEB && !touch && width >= 992;
  const dragEnabled = projectMode && !folded && hostReady && !filter && !menu && !rename && !archive && !selection;
  const dragHost = useNativeDragHost();
  const drag = useDragList({
    keys: visible, enabled: dragEnabled, move, palette, border: theme.colors.border, dragHost,
  });
  const available = useMemo(() => new Set([...pins, ...rows].flatMap(g => g.items.map(w => w.key))), [pins, rows]);
  const availableRef = useRef(available);
  useLayoutEffect(() => { availableRef.current = available; }, [available]);
  const visibleHostIds = useMemo(() => new Set([
    ...visible.map(key => lookup.get(key)!.hostId),
    ...[...pins, ...rows].flatMap(g => g.items.map(w => w.hostId)),
  ]), [visible, lookup, pins, rows]);

  // Never include a filtered or no-longer-present workspace in a later batch.
  useEffect(() => {
    if (archiving || !selection) return;
    if ([...selection.keys()].some(key => !available.has(key))) {
      setSelection(new Map([...selection].filter(([key]) => available.has(key))));
    }
  }, [archiving, available, selection]);

  const select = useCallback((target: Target) => {
    setSelection(prev => {
      const next = new Map(prev);
      const key = target.reference.key;
      if (!next.delete(key)) next.set(key, target);
      return next;
    });
  }, []);
  const openProject = useLatestAction((project: ProjectRef) => navigation.openProject(project));
  const visit = useLatestAction((target: Target) => {
    if (target.indicator === "attention" || settings.unread[target.reference.key] === target.stamp) {
      mark(target.reference, target, false, false);
    }
    navigation.openWorkspace(target.reference);
  });
  const requestArchive = useCallback((...targets: Target[]) => {
    if (!targets.length) return;
    setWarning("");
    setArchive(targets);
  }, []);
  const confirmArchive = async () => {
    if (!archive || archivingRef.current) return;
    archivingRef.current = true;
    setArchiving(true);
    setWarning("");
    const failures: Target[] = [];
    const errors: string[] = [];
    try {
      for (const target of archive) {
        if (!mounted.current) return;
        try {
          if (!availableRef.current.has(target.reference.key)) throw new Error("工作区已不可用");
          const fresh = await paseo.workspaces.ref(target.reference).refresh();
          if (!mounted.current) return;
          if (!fresh || fresh.id !== target.reference.id || fresh.archivingAt != null || fresh.internal ||
              !availableRef.current.has(target.reference.key)) {
            throw new Error("工作区已变更或正在归档");
          }
          const result = await paseo.workspaces.ref(target.reference).archive();
          if (result.error != null || result.warnings?.length || !result.archivedAt ||
              result.workspaceId !== target.reference.id) {
            const detail = [result.error, ...(result.warnings ?? []).map(w => w.message)].filter(Boolean).join("\n");
            throw new Error(detail || "主机未确认归档，请检查工作区状态。");
          }
        } catch (error) {
          failures.push(target);
          errors.push(target.label + " · " + (error instanceof Error ? error.message : String(error)));
        }
      }
      if (!mounted.current) return;
      setArchive(failures.length ? failures : null);
      if (selection) setSelection(failures.length ? new Map(failures.map(t => [t.reference.key, t])) : null);
      if (errors.length) setWarning(errors.join("\n"));
      const count = archive.length - failures.length;
      if (count) toast.show("已归档 " + count + " 个工作区", { variant: "success" });
    } finally {
      archivingRef.current = false;
      if (mounted.current) setArchiving(false);
    }
  };

  const finishEdit = useLatestAction((text?: string): boolean => {
    if (!rename) return true;
    const key = rename.reference.key;
    if (renamingKeysRef.current.has(key)) {
      toast.show("正在保存该工作区的新名称", { variant: "info" });
      return false;
    }
    const value = text?.trim();
    if (!value || value === rename.title) {
      if (text != null && !value) {
        toast.show("名称不能为空", { variant: "warning" });
        if (!inline) return false;
      }
      setRename(null);
      return true;
    }
    const targetRef = rename.reference;
    renamingKeysRef.current.add(key);
    if (inline) setRename(null);
    else setRenamingModal(true);
    void (async () => {
      try {
        const result = await paseo.workspaces.ref(targetRef).setTitle(value);
        if (result.title !== value) throw new Error("主机未确认新名称");
        if (!inline) setRename(null);
      } catch (error) {
        toast.show("重命名失败，" + String(error), { variant: "warning" });
      } finally {
        renamingKeysRef.current.delete(key);
        if (!inline) setRenamingModal(false);
      }
    })();
    return true;
  });

  const copy = useLatestAction((value: string) => {
    void copyText(value).then(
      () => toast.show("已复制", { variant: "success" }),
      error => toast.show("复制失败，" + String(error), { variant: "warning" }),
    );
  });
  const menuKey = menu?.reference.key ?? (filter ? "preferences" : undefined);
  const editing = inline ? rename?.reference.key : undefined;
  const canPreview = useLatestAction(() => !menuKey);
  const interaction = useMemo(() => ({ selection, editing, menuKey }), [selection, editing, menuKey]);
  const dragMode = useMemo(() => ({ dragEnabled, dragHost }), [dragEnabled, dragHost]);
  const ui = useMemo<SidebarUI>(() => ({
    theme, touch, palette, openProject, openMenu: setMenu, archive: requestArchive,
    copy, finishEdit, canPreview, select, visit, settings,
  }), [theme, touch, palette, openProject, requestArchive, copy, finishEdit, canPreview, select, visit, settings]);

  const menuItems: MenuItems = [];
  if (menu) {
    const { directory, branch, reference, indicator, isPinned } = menu;
    if (directory.trim()) menuItems.push({ icon: "Copy", label: "复制路径", run: () => copy(workspaceClipboardPath(directory)) });
    if (branch) menuItems.push({ icon: "Copy", label: "复制分支名称", run: () => copy(branch) });
    menuItems.push({ icon: "Pencil", label: "重命名工作区", run: () => setRename(menu) });
    if (indicator === "attention" || indicator === "failed") {
      menuItems.push({ icon: "CircleCheck", label: "标记为已读", run: () => mark(reference, menu, false, true) });
    } else if (indicator === "done") {
      menuItems.push({ icon: "Circle", label: "标记为未读", run: () => mark(reference, menu, true, true) });
    }
    menuItems.push({ icon: isPinned ? "PinOff" : "Pin", label: isPinned ? "取消置顶" : "置顶",
      run: () => void togglePin(menu) });
    if (directory.trim() && folderHost === reference.hostId) {
      menuItems.push({ icon: "FolderOpen", label: "在文件管理器中打开", run: () => {
        const { hostId, id } = reference;
        let path = directory;
        const open = async () => {
          const current = await folderHostId(async () => (await paseo.hosts.list()).self.serverId);
          if (!mounted.current) return;
          if (current !== hostId) throw new Error("文件管理器所在主机已改变。");
          return openInFileManager(hostId, async () => {
            const fresh = await paseo.workspaces.ref(reference).refresh();
            if (!mounted.current || !fresh || fresh.id !== id || fresh.internal || fresh.archivingAt != null) {
              throw new Error("工作区已不可用。");
            }
            if (!sameWorkspaceDirectory(fresh.workspaceDirectory, directory)) {
              throw new Error(`工作区目录已改变，当前目录「${fresh.workspaceDirectory || "空路径"}」。`);
            }
            path = fresh.workspaceDirectory;
            const result = await openFolder({ hostId, validateWorkspaceId: id, expectedDirectory: directory });
            if (!result.verifiedDirectory) throw new Error("主机未返回校验后的目录，请检查客户端与主机插件版本。");
            path = result.verifiedDirectory;
            return mounted.current ? path : undefined;
          }, () => openFolder({ hostId, workspaceId: id }));
        };
        void open().then(route => {
          if (route === "rpc") toast.show("已在主机启动文件管理器", { variant: "info" });
        }).catch(error => toast.show(`打开文件夹「${path}」失败，${String(error)}`, { variant: "warning" }));
      } });
    }
    menuItems.push(
      { icon: "SquareCheckBig", label: "选择", run: () => select(menu) },
      { icon: "Archive", label: "归档", run: () => requestArchive(menu) },
    );
  }

  function group(key: string): GroupProps {
    return {
      pins: projectMode ? pinned.get(key) ?? EMPTY : EMPTY, rows: ordinary.get(key) ?? EMPTY, activity,
      active: active.workspace?.key, collapsed: collapsed.has(key), drag,
      onToggle: () => settings.toggle("collapsedProjectKeys", key),
    };
  }
  const other = group(UNGROUPED_KEY);
  const hasOther = other.rows.length + other.pins.length > 0;
  const globalPins = !projectMode ? pins[0]?.items ?? EMPTY : EMPTY;
  const pinsFolded = settings.collapsedSections.includes("pinned");
  const peek = folded && active.workspace && (projectMode ? available.has(active.workspace.key)
    : rows.some(group => group.items.some(row => row.key === active.workspace!.key))) ? active.workspace : null;
  const step = (key: string, delta: -1 | 1) => {
    const index = projects.indexOf(key);
    if (index === -1) return undefined;
    const anchor = projects[index + delta];
    if (!hostReady || !anchor) return undefined;
    return () => move({ visible: projects, key, anchor, after: delta > 0 });
  };

  return (
    <UI.Provider value={ui}>
      <Interaction.Provider value={interaction}>
        <DragMode.Provider value={dragMode}>
          <SidebarMetaProvider showBackground={settings.showBackground} theme={theme} touch={touch} rowItems={settings.rowItems} titleSource={settings.titleSource}
            checksDisplay={settings.checksDisplay} groupMode={groupMode} visibleHostIds={visibleHostIds}>
            <View style={{ flex: 1, minHeight: 0 }} {...dragHost?.handlers}>
              <ScrollView {...dragHost?.scrollProps}
                style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 8 }}>
                {globalPins.length > 0 && <>
                  <WorkspacesHeader pinned collapsed={pinsFolded} toggle={() => settings.toggle("collapsedSections", "pinned")} />
                  <FlatRows rows={globalPins} active={active.workspace?.key} activity={activity} pinned collapsed={pinsFolded} />
                  <View style={{ height: 1, backgroundColor: palette.borderAccent }} />
                </>}
                <WorkspacesHeader collapsed={folded}
                  toggle={() => settings.toggle("collapsedSections", "workspaces")} filter={setFilter} />
                {settings.failed && <GroupLink title="侧边栏设置暂不可用，点击重试" onPress={settings.retry} />}
                {folded ? (
                  peek && <WorkspaceRow reference={peek} selected />
                ) : projectMode ? (
                  <>
                    {hasOther && <Group {...other} name="无项目" />}
                    <View ref={drag.web?.root} collapsable={false}>
                      {visible.map(key => <ProjectSection key={key} project={lookup.get(key)!} {...group(key)} />)}
                    </View>
                  </>
                ) : groupMode === "status" ? STATUS_ORDER.map(key => ordinary.has(key) && (
                  <Group key={key} {...group(key)} name={STATUS[key]} bucket={key}
                    collapsed={settings.collapsedSections.includes(key)}
                    onToggle={() => settings.toggle("collapsedSections", key)} />
                )) : (
                  <FlatRows rows={other.rows} activity={activity} active={active.workspace?.key} />
                )}
                {!folded && !available.size && !(projectMode && visible.length) && (
                  filtered ? <GroupLink title="清除筛选" onPress={() => settings.set({ selectedProjectKeys: [], selectedHostIds: [] })} />
                    : <Text style={{ padding: 8, fontFamily: uiFontFamily, color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
                      暂无工作区
                    </Text>
                )}
              </ScrollView>
              {selection && <SelectionBar count={selection.size} exit={() => setSelection(null)}
                archive={() => requestArchive(...selection.values())} />}
              {menu && <SidebarMenu anchor={menu} items={menuItems} title={menu.label}
                close={() => setMenu(null)} theme={theme} touch={touch} palette={palette} />}
              {filter && <PreferencesMenu anchor={filter} theme={theme} touch={touch} palette={palette}
                settings={settings} projects={projects.map(key => lookup.get(key)!)} selected={selected}
                hostIds={hostIds} step={step} pinned={pinned} ordinary={ordinary} close={() => setFilter(null)} />}
              {rename && !inline && <RenameDialog key={rename.reference.key} rename={rename} renamingModal={renamingModal}
                close={() => setRename(null)} finishEdit={finishEdit} />}
              {archive && <ArchiveDialog archive={archive} archiving={archiving} warning={warning}
                close={() => setArchive(null)} confirmArchive={confirmArchive} />}
            </View>
          </SidebarMetaProvider>
        </DragMode.Provider>
      </Interaction.Provider>
    </UI.Provider>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  header: {
    flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 8, paddingRight: 12,
    marginBottom: 2, borderRadius: 8, userSelect: "none",
  },
});
