import type { PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import type { WorkspaceRef } from "@getpaseo/plugin/client";
import type { SidebarDevice, SidebarHost } from "../shared/sidebar";

export const UNGROUPED_KEY = "__ungrouped__";
export const STATUS = {
  needs_input: "需要输入", failed: "失败", attention: "待查看",
  running: "运行中", waiting: "等待中", done: "已完成",
} satisfies Record<WorkspaceIndicator, string>;
export const STATUS_ORDER = Object.keys(STATUS) as WorkspaceIndicator[];
const PRIORITY = ["needs_input", "failed", "running", "waiting", "attention"] as const;

// 3297. Keep the saved choice while a different grouping temporarily hides it.
export const SORTS = {
  project: ["manual", "created", "lastPrompt"],
  status: [],
  none: ["created", "lastPrompt", "status", "statusChange"],
} as const;
export function resolveSort({ groupMode, workspaceSort }: SidebarDevice) {
  return SORTS[groupMode].find(v => v === workspaceSort) ?? (groupMode === "status" ? null : "created");
}

export function timestamp(value: string | null) {
  return value ? Date.parse(value) || 0 : 0;
}

// 3355 → 3356 → 563. The clipboard gets a normalized display path. The editor
// bridge must receive the original native path, including any UNC prefix.
export function workspaceClipboardPath(directory: string) {
  if (/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(directory)) {
    const path = directory.replace(/\\/g, "/")
      .replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
    const drive = /^([a-z]):\/(.*)$/i.exec(path);
    if (drive) return drive[1].toUpperCase() + ":/" + drive[2].replace(/\/+$/, "");
    if (/^\/\/[^/]+\/[^/]+/.test(path)) return path.replace(/\/+$/, "");
  }
  return directory.replace(/\/+$/, "") || "/";
}

export function readStamp(w: PluginWorkspaceSnapshot) {
  return JSON.stringify([w.indicator, w.statusEnteredAt, w.lastPromptAt]);
}

export function indicatorFor(w: PluginWorkspaceSnapshot, prefs: Pick<SidebarDevice, "read" | "unread">) {
  const key = w.ref.key;
  if (w.indicator === "done" && prefs.unread[key] === readStamp(w)) return "attention";
  if ((w.indicator === "attention" || w.indicator === "failed") && prefs.read[key] === readStamp(w)) {
    return "done";
  }
  return w.indicator;
}

type Snapshot = PluginWorkspaceSnapshot;
// Use the same visibility predicate for all projections. Ref lists are interned
// by the SDK, so the separate activity groups also track changes in-place.
export function sidebarQueries(prefs: SidebarDevice, selected: ReadonlySet<string>, hosts: ReadonlySet<string>) {
  const sort = resolveSort(prefs);
  const project = prefs.groupMode === "project";
  const bucket = (w: Snapshot) => indicatorFor(w, prefs);
  const visible = (w: Snapshot) => (prefs.showBackground || !w.background) && w.archivingAt == null &&
    (!selected.size || !!w.project && selected.has(w.project.key)) &&
    (!hosts.size || hosts.has(w.hostId));
  const byProject = (w: Snapshot) => w.project?.key ?? UNGROUPED_KEY;
  const all = () => UNGROUPED_KEY;
  const ordinary = (w: Snapshot) => visible(w) && w.pinnedAt == null;
  const byKey = (a: Snapshot, b: Snapshot) => a.ref.key.localeCompare(b.ref.key);
  const byTime = (w: Snapshot) => timestamp(sort === "lastPrompt" ? w.lastPromptAt ?? w.createdAt : w.createdAt);
  const orderBy = (a: Snapshot, b: Snapshot) => {
    if (prefs.groupMode === "status" || sort === "status" || sort === "statusChange") {
      const rank = sort === "status" ? STATUS_ORDER.indexOf(bucket(a)) - STATUS_ORDER.indexOf(bucket(b)) : 0;
      return rank || timestamp(b.statusEnteredAt) - timestamp(a.statusEnteredAt) ||
        (a.projectDisplayName ?? "").localeCompare(b.projectDisplayName ?? "") ||
        a.name.localeCompare(b.name) || byKey(a, b);
    }
    return byTime(b) - byTime(a) || byKey(a, b);
  };
  return {
    pins: {
      where: (w: Snapshot) => visible(w) && w.pinnedAt != null,
      orderBy: (a: Snapshot, b: Snapshot) => timestamp(b.pinnedAt) - timestamp(a.pinnedAt) || byKey(a, b),
      groupBy: project ? byProject : all,
    },
    rows: { where: ordinary, orderBy, groupBy: project ? byProject : prefs.groupMode === "status" ? bucket : all },
    activity: { where: (w: Snapshot) => ordinary(w) && bucket(w) !== "done", groupBy: bucket },
  };
}

export function activityIndex(groups: readonly { key: string; items: readonly WorkspaceRef[] }[]) {
  const result = new Map<string, WorkspaceIndicator>();
  for (const indicator of PRIORITY) {
    const group = groups.find(g => g.key === indicator);
    if (group) for (const ref of group.items) result.set(ref.key, indicator);
  }
  return result;
}

export function visibleRows(
  rows: readonly WorkspaceRef[],
  activity: ReadonlyMap<string, WorkspaceIndicator>,
  activeKey: string | undefined,
  collapsed: boolean,
  expanded: boolean,
  pinned = false,
) {
  if (collapsed) {
    const status = new Set(rows.map(row => activity.get(row.key)));
    return {
      items: rows.filter(row => row.key === activeKey),
      hidden: 0,
      badge: PRIORITY.find(value => status.has(value)),
    };
  }
  const baseline: WorkspaceRef[] = [];
  let peek: WorkspaceRef | undefined;
  for (const row of rows) {
    if (baseline.length < (pinned ? 20 : 7) || (!pinned && activity.has(row.key))) baseline.push(row);
    else if (row.key === activeKey) peek = row;
  }
  const hidden = rows.length - baseline.length - (peek ? 1 : 0);
  return {
    items: expanded || !hidden ? rows : baseline, hidden, badge: undefined,
    leading: expanded || !hidden ? undefined : peek,
  };
}

export type ProjectMove = {
  visible: readonly string[];
  key: string;
  anchor: string;
  after: boolean;
};

// 3805 sorts pins by pinnedAt before 3780 applies stored order. Like 2180,
// keep each unknown key in its incoming slot, including newly pinned rows at the top.
export function composeOrder(stored: readonly string[], online: readonly string[]) {
  const available = new Set(online);
  const saved = new Set(stored.filter(k => available.has(k)));
  const items = [...saved];
  let cursor = 0;
  return online.map(key => saved.has(key) ? items[cursor++] : key);
}

export function orderRows(rows: readonly WorkspaceRef[], stored: readonly string[] | undefined) {
  if (!stored?.length) return rows;
  const refs = new Map(rows.map(row => [row.key, row]));
  return composeOrder(stored, [...refs.keys()]).map(key => refs.get(key)!);
}

// Reapply the move relative to the drop target on each fresh revision. Never
// overwrite slots owned by filtered, offline or newly discovered projects.
export function moveProjects(
  stored: readonly string[],
  online: readonly string[],
  move: ProjectMove,
) {
  const current = composeOrder(stored, online);
  const onlineSet = new Set(online);
  let pos = 0;
  const full = [...new Set(stored)].map(key => onlineSet.has(key) ? current[pos++] : key);
  full.push(...current.slice(pos));
  const allowed = new Set(move.visible);
  const visible = full.filter(key => allowed.has(key));
  const from = visible.indexOf(move.key);
  if (from < 0 || move.key === move.anchor || !visible.includes(move.anchor)) return full;
  visible.splice(from, 1);
  visible.splice(visible.indexOf(move.anchor) + Number(move.after), 0, move.key);
  let cursor = 0;
  return full.map(key => allowed.has(key) ? visible[cursor++] : key);
}

export type WorkspaceOrder = "pinnedOrderByProject" | "workspaceOrderByProject";

// 3869 keeps row orders independent. Scope both the source and its anchor to
// the same project list, including when replaying an edit against a new revision.
export function reorderWorkspaces(
  state: SidebarHost, field: WorkspaceOrder, project: string,
  rows: readonly WorkspaceRef[], change: ProjectMove,
) {
  const keys = rows.map(row => row.key);
  const allowed = new Set(keys);
  const visible = change.visible.filter(key => allowed.has(key));
  if (change.key === change.anchor || !visible.includes(change.key) || !visible.includes(change.anchor)) return state;
  const orders = state[field];
  const next = moveProjects(orders[project] ?? [], keys, { ...change, visible });
  return { ...state, [field]: { ...orders, [project]: next } };
}

export function removeReleasedPins(state: SidebarHost, released: ReadonlySet<string>): SidebarHost {
  const pinnedOrderByProject = { ...state.pinnedOrderByProject };
  for (const [project, keys] of Object.entries(pinnedOrderByProject)) {
    const remaining = keys.filter(key => !released.has(key));
    if (remaining.length === keys.length) continue;
    if (remaining.length) pinnedOrderByProject[project] = remaining;
    else delete pinnedOrderByProject[project];
  }
  return { ...state, pinnedOrderByProject };
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
export function relativeTime(ts: number, now: number) {
  const mins = Math.floor((now - ts) / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return mins + "m";
  if (mins < 1440) return Math.floor(mins / 60) + "h";
  if (mins < 10080) return Math.floor(mins / 1440) + "d";
  const d = new Date(ts);
  return MONTHS[d.getMonth()] + " " + d.getDate();
}
