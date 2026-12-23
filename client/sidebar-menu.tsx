import type { PluginTheme } from "@getpaseo/plugin";
import { useHosts, useProject, useWorkspace, type ProjectRef, type WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon, Modal, ProjectIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Modal as Overlay, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import type { SidebarDevice } from "../shared/sidebar";
import { orderRows, resolveSort, SORTS, UNGROUPED_KEY, type WorkspaceOrder } from "./sidebar-model";
import type { SidebarSettings } from "./sidebar-settings";
import { uiFontFamily, type Palette } from "./sidebar-status";
import { projectIconInitial, revealMenu } from "./web";

export type Anchor = { x: number; y: number; alignEnd?: boolean };
type Entry = {
  key?: string;
  label: string;
  value?: string;
  icon?: string;
  hostStatus?: ReturnType<typeof useHosts>[number]["status"];
  project?: ProjectRef;
  workspace?: WorkspaceRef;
  checked?: boolean;
  indicator?: boolean;
  keepOpen?: boolean;
  disabled?: boolean;
} & (
  | { run: () => void; children?: never; reorder?: never }
  | { children: MenuItems; run?: never; reorder?: never }
  | { reorder: { up?: () => void; down?: () => void }; run?: never; children?: never }
);
export type MenuItems = (Entry | null)[];
type MenuProps = {
  anchor: Anchor;
  theme: PluginTheme;
  palette: Palette;
  touch: boolean;
  close: () => void;
};
type Branch = { key: string; x: number; y: number; title: string };
type ItemProps = {
  item: Entry; theme: PluginTheme; touch: boolean; active: boolean;
  enter: (ref: View | null, click: boolean, label: string) => void;
  cancel: () => void;
};

function ProjectItem(props: ItemProps & { project: ProjectRef }) {
  const name = useProject(props.project, p => p.displayName);
  return <Item {...props} item={{ ...props.item, label: name || "未命名项目" }} />;
}

function WorkspaceItem(props: ItemProps & { workspace: WorkspaceRef }) {
  const name = useWorkspace(props.workspace, w => w.name);
  return <Item {...props} item={{ ...props.item, label: name || "未命名工作区" }} />;
}

const projectIconRef = (ref: View | null) => projectIconInitial(ref, uiFontFamily, 8);

function Item({ item, theme, touch, active, enter, cancel }: ItemProps) {
  const { colors, fontSize } = theme;
  const node = useRef<View>(null);
  const { label, icon, checked, value, children, disabled, project, reorder, hostStatus } = item;
  const size = fontSize?.base ?? 14;
  const arrow = (up: boolean, action?: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={(up ? "上移 " : "下移 ") + label}
      disabled={!action} onPress={action} style={styles.arrow}>
      <Icon name={up ? "ChevronUp" : "ChevronDown"} size={16}
        color={action ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
  return (
    <View style={styles.line}>
      <Pressable ref={node} accessibilityRole="menuitem" accessibilityLabel={label}
        accessibilityState={{ checked, disabled, expanded: children ? active : undefined }}
        disabled={disabled || !!reorder}
        onHoverIn={touch ? undefined : () => enter(node.current, false, label)}
        onHoverOut={cancel} onPress={() => enter(node.current, true, label)}
        style={({ hovered, pressed, focused }: { hovered?: boolean; pressed: boolean; focused?: boolean }) =>
          [styles.item, { minHeight: touch ? 44 : 28, opacity: disabled ? 0.5 : 1,
            backgroundColor: active || (!disabled && !reorder && (hovered || pressed || focused))
              ? colors.surface2 : "transparent" }]}
      >
        {(icon || project) && <View style={styles.slot} ref={project ? projectIconRef : undefined}>
          {project ? <ProjectIcon project={project} displayName={label} size={14} />
            : <Icon name={icon!} size={14} color={colors.foregroundMuted} />}
          {hostStatus && <View style={[styles.hostDot, { borderColor: colors.surface1,
            backgroundColor: hostStatus === "online" ? colors.statusSuccess
              : hostStatus === "connecting" ? colors.statusWarning : colors.statusDanger }]} />}
        </View>}
        <Text numberOfLines={1} style={[styles.label, { color: colors.foreground, fontSize: size }]}>{label}</Text>
        {children ? (
          <View style={styles.trailing}>
            {value && <Text numberOfLines={1} style={[styles.value, { fontSize: size, color: colors.foregroundMuted }]}>
              {value}
            </Text>}
            {item.indicator && <View style={[styles.indicator, { backgroundColor: colors.accent }]} />}
            <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
          </View>
        ) : checked && (
          <View style={styles.trailing}><Icon name="Check" size={16} color={colors.foregroundMuted} /></View>
        )}
      </Pressable>
      {reorder && <>{arrow(true, reorder.up)}{arrow(false, reorder.down)}</>}
    </View>
  );
}

const id = (item: Entry) => item.key ?? item.label;
const within = (pos: number, limit: number) => Math.max(8, Math.min(pos, limit - 8));

// Desktop pages are siblings, so a long project list can scroll without
// clipping its submenu. Touch layouts use one sheet with a back stack.
export function SidebarMenu({ items, title, preferences, anchor, theme, touch, palette, close }:
  MenuProps & { items: MenuItems; title: string; preferences?: boolean }) {
  const { width, height } = useWindowDimensions();
  const [path, setPath] = useState<Branch[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const pages = [{ items, title, ...anchor }];
  for (const branch of path) {
    const entry = pages[pages.length - 1].items.find(i => i && id(i) === branch.key);
    if (!entry?.children) break;
    pages.push({ items: entry.children, ...branch });
  }
  const back = () => path.length ? setPath(path.slice(0, -1)) : close();
  const pageWidth = (depth: number, entries: MenuItems) => {
    const desired = depth ? (entries.some(i => i?.project) ? 232 : 180) : preferences ? 232 : 260;
    return Math.min(desired, width - 16);
  };
  const render = (depth: number) => pages[depth].items.map((item, index) => {
    if (!item) return <View key={"sep" + index} style={{ height: 1, marginVertical: 4, backgroundColor: palette.borderAccent }} />;
    const key = id(item);
    const enter = (node: View | null, click: boolean, title: string) => {
      cancel();
      if (item.disabled || item.reorder) return;
      if (click && item.run) {
        if (!item.keepOpen) close();
        item.run();
        return;
      }
      const open = () => {
        const parent = path.slice(0, depth);
        if (!item.children) {
          if (path.length > depth) setPath(parent);
          return;
        }
        const show = (x: number, y: number) => setPath([...parent, { key, x, y, title }]);
        if (touch) show(0, 0);
        else node?.measureInWindow((x, y, w) => {
          // The button is inset 5px from its surface, matching the flyout offset in 806.
          const nextWidth = pageWidth(depth + 1, item.children!);
          show(x + w + nextWidth <= width - 8 ? x + w : x - nextWidth, y);
        });
      };
      if (click) open();
      else timer.current = setTimeout(open, 90);
    };
    const props = { item, theme, touch, active: path[depth]?.key === key, enter, cancel };
    if (item.workspace) return <WorkspaceItem key={key} {...props} workspace={item.workspace} />;
    return item.project ? <ProjectItem key={key} {...props} project={item.project} /> : <Item key={key} {...props} />;
  });
  if (touch) {
    const depth = pages.length - 1;
    return (
      <Modal title={pages[depth].title} open onOpenChange={open => { if (!open) back(); }}>
        <Modal.Content key={depth} contentContainerStyle={{ paddingHorizontal: 0, paddingVertical: 4, gap: 0 }}>
          {depth > 0 && <Item item={{ icon: "ArrowLeft", label: "返回", run: back }} theme={theme} touch active={false}
            cancel={cancel} enter={back} />}
          {render(depth)}
        </Modal.Content>
      </Modal>
    );
  }
  const backdrop = {
    onContextMenu: (e: { preventDefault(): void }) => { e.preventDefault(); close(); },
  };
  return (
    <Overlay transparent visible animationType="none" onRequestClose={back}>
      <View style={{ flex: 1 }} {...backdrop}>
        <Pressable accessibilityLabel="关闭菜单" style={StyleSheet.absoluteFillObject} onPress={close} />
        {pages.map((page, depth) => {
          const menuWidth = pageWidth(depth, page.items);
          const pageHeight = Math.min(height - 16, page.items.reduce((h, entry) => h + (entry ? 28 : 9), 10));
          return (
            <View ref={revealMenu} key={depth + page.title} accessibilityRole="menu" onPointerEnter={cancel}
              style={[styles.floating, {
                width: menuWidth, maxHeight: height - 16, backgroundColor: theme.colors.surface1,
                borderColor: palette.borderAccent, boxShadow: palette.menuShadow,
                left: within(page.x - (!depth && (preferences || anchor.alignEnd) ? menuWidth : 0), width - menuWidth),
                top: within(page.y, height - pageHeight),
              }]}>
              <ScrollView style={{ flexGrow: 0, maxHeight: height - 18 }}
                contentContainerStyle={{ paddingVertical: 4 }}>{render(depth)}</ScrollView>
            </View>
          );
        })}
      </View>
    </Overlay>
  );
}

const GROUP = { project: "项目", status: "状态", none: "不分组" };
const SORT = { manual: "手动", created: "创建时间", lastPrompt: "最近提示词", status: "状态", statusChange: "状态变更" };
const TITLE = { title: "标题", branch: "分支名称" };
const SHOW = {
  branch: ["分支", "GitBranch"], project: ["项目", "Folder"], host: ["主机", "Server"],
  changeRequest: ["拉取请求", "GitPullRequest"], services: ["服务", "Globe"],
  waitingCount: ["等待数量", "Hourglass"], heartbeats: ["心跳", "HeartPulse"],
} satisfies Record<keyof SidebarDevice["rowItems"], string[]>;
const CHECKS = { iconAndText: "图标和文字", icon: "仅图标", none: "隐藏" };

function choices<K extends string>(labels: Record<K, string>, active: K, select: (key: K) => void,
  icons?: Record<K, string>, values: readonly K[] = Object.keys(labels) as K[]): MenuItems {
  return values.map(key => ({
    label: labels[key], icon: icons?.[key], checked: key === active, run: () => select(key),
  }));
}

export function PreferencesMenu({ settings: s, projects, selected, hostIds, step, pinned, ordinary, ...props }: MenuProps & {
  settings: SidebarSettings; projects: ProjectRef[]; selected: ReadonlySet<string>; hostIds: ReadonlySet<string>;
  step: (key: string, delta: -1 | 1) => (() => void) | undefined;
  pinned: ReadonlyMap<string, readonly WorkspaceRef[]>;
  ordinary: ReadonlyMap<string, readonly WorkspaceRef[]>;
}) {
  const hosts = useHosts();
  const sort = resolveSort(s);
  const show: MenuItems = (Object.keys(SHOW) as (keyof typeof SHOW)[]).map(key => ({
    label: SHOW[key][0], icon: SHOW[key][1], checked: s.rowItems[key], keepOpen: true,
    run: () => s.toggleRowItem(key),
  }));
  show.push({
    label: "检查", icon: "CircleCheck", children: choices(CHECKS, s.checksDisplay, checksDisplay => s.set({ checksDisplay }),
      { iconAndText: "Captions", icon: "CircleCheck", none: "EyeOff" }),
  }, null);
  for (const key of ["diff", "timestamp"] as const) {
    show.push({
      label: key === "diff" ? "差异统计" : "最近活动", icon: key === "diff" ? "Diff" : "Clock",
      checked: s.trailing === key, keepOpen: true, run: () => s.set({ trailing: s.trailing === key ? "none" : key }),
    });
  }
  const items: MenuItems = [{
    label: "分组", value: GROUP[s.groupMode],
    children: choices(GROUP, s.groupMode, groupMode => s.set({ groupMode }),
      { project: "Folder", status: "Circle", none: "List" }),
  }];
  if (sort) items.push({ label: "排序", value: SORT[sort],
    children: choices(SORT, sort, workspaceSort => s.set({ workspaceSort }), undefined, SORTS[s.groupMode]) });
  items.push({
    label: "标题", value: TITLE[s.titleSource],
    children: choices(TITLE, s.titleSource, titleSource => s.set({ titleSource }), { title: "Type", branch: "GitBranch" }),
  }, { label: "显示", children: show });
  if (hosts.length > 1 || projects.length > 0) items.push(null);
  if (hosts.length > 1) items.push({
    label: "主机", indicator: !!hostIds.size, children: [
      { label: "所有主机", checked: !hostIds.size, keepOpen: true, run: () => s.set({ selectedHostIds: [] }) },
      ...hosts.map(h => ({ key: h.serverId, label: h.label?.trim() || h.serverId, icon: "Server",
        hostStatus: h.status, keepOpen: true,
        checked: hostIds.has(h.serverId), run: () => s.toggle("selectedHostIds", h.serverId) })),
    ],
  });
  const filters: MenuItems = [
    { label: "所有项目", checked: !selected.size, keepOpen: true, run: () => s.set({ selectedProjectKeys: [] }) },
    ...projects.map(project => ({ key: project.key, label: "", project, checked: selected.has(project.key),
      keepOpen: true, run: () => s.toggle("selectedProjectKeys", project.key) })),
  ];
  if (props.touch && projects.length > 1) filters.push(null, {
    label: "调整项目顺序", icon: "ArrowUpDown", disabled: !s.hostReady,
    children: projects.map(project => ({ key: project.key, label: "", project,
      reorder: { up: step(project.key, -1), down: step(project.key, 1) } })),
  });
  if (props.touch && s.groupMode === "project") {
    // Build each set of arrows against its own list. Pin ordering is always
    // available, even when ordinary workspaces are ordered by time.
    const groups: MenuItems = [];
    const controls = (key: string, field: WorkspaceOrder, rows?: readonly WorkspaceRef[]): MenuItems => {
      if (!rows || rows.length < 2) return [];
      const refs = orderRows(rows, s[field][key]);
      const visible = refs.map(ref => ref.key);
      const move = (index: number, delta: -1 | 1) => {
        const anchor = visible[index + delta];
        return anchor && s.hostReady ? () => s.moveWorkspace(field, key, rows, {
          visible, key: visible[index], anchor, after: delta > 0,
        }) : undefined;
      };
      return refs.map((workspace, i) => ({ key: workspace.key, workspace, label: "",
        icon: field === "pinnedOrderByProject" ? "Pin" : undefined,
        reorder: { up: move(i, -1), down: move(i, 1) } }));
    };
    for (const project of [undefined, ...projects]) {
      const key = project?.key ?? UNGROUPED_KEY;
      const pins = controls(key, "pinnedOrderByProject", pinned.get(key));
      const rows = sort === "manual" ? controls(key, "workspaceOrderByProject", ordinary.get(key)) : [];
      if (!pins.length && !rows.length) continue;
      const children = pins.length && rows.length ? [...pins, null, ...rows] : [...pins, ...rows];
      groups.push({ key, project, label: project ? key : "无项目", children });
    }
    if (groups.length) filters.push({
      label: "调整工作区顺序", icon: "ArrowUpDown", disabled: !s.hostReady, children: groups,
    });
  }
  if (projects.length || filters.length > 1) items.push({ label: "项目", indicator: !!selected.size, children: filters });
  items.push(null, { label: "显示后台工作区", checked: s.showBackground, keepOpen: true,
    run: () => s.set({ showBackground: !s.showBackground }) });
  return <SidebarMenu {...props} title="显示" preferences items={items} />;
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", flexShrink: 0 },
  item: {
    flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0, borderRadius: 6,
    marginHorizontal: 4, paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1, borderColor: "transparent",
    outlineWidth: 0, outlineColor: "transparent",
  },
  label: { fontFamily: uiFontFamily, fontWeight: "normal", lineHeight: 18, flexShrink: 1, minWidth: 0 },
  value: { fontFamily: uiFontFamily, fontWeight: "normal", flexShrink: 1 },
  trailing: { marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 6 },
  slot: { width: 16, alignItems: "center", justifyContent: "center" },
  hostDot: { position: "absolute", right: -1, bottom: -2, width: 8, height: 8, borderWidth: 1, borderRadius: 4 },
  arrow: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  indicator: { width: 6, height: 6, borderRadius: 3 },
  floating: {
    position: "absolute", borderRadius: 8, borderWidth: 1, overflow: "hidden",
  },
});
