import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { useHosts, useWorkspace, type WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject,
} from "react";
import { Animated, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Interaction, useUI, type Hit, type Target } from "./sidebar-context";
import { indicatorFor, readStamp, relativeTime, STATUS, timestamp } from "./sidebar-model";
import { RowBadges, RowMeta, useWorkspaceBranch } from "./sidebar-meta";
import { useNativeDragItem, type useNativeDragList } from "./sidebar-native-drag";
import { StatusMark, uiFontFamily } from "./sidebar-status";
import { scrim, showHoverCard, touchBrowser, type useProjectDrag } from "./web";

const WEB = Platform.OS === "web";
const DragSection = WEB ? View : Animated.View;

// Match the host's clock boundaries. Only subscribed labels whose text
// actually changed need a render, even when the sidebar has many projects.
function clock(interval: number) {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    timer = setTimeout(() => {
      schedule();
      for (const tick of listeners) tick();
    }, interval - Date.now() % interval);
  }
  return (tick: () => void) => {
    listeners.add(tick);
    if (listeners.size === 1) schedule();
    return () => {
      listeners.delete(tick);
      if (!listeners.size) clearTimeout(timer);
    };
  };
}
const minute = clock(60000);
const halfHour = clock(1800000);
const hour = clock(3600000);
const staticTime = () => () => {};

function RowTime({ value }: { value: string | null }) {
  const { theme, palette } = useUI();
  const ts = timestamp(value);
  const elapsed = Date.now() - ts;
  const subscribe = elapsed < 3600000 ? minute : elapsed < 86400000 ? halfHour
    : elapsed < 604800000 ? hour : staticTime;
  const label = useSyncExternalStore(subscribe, () => ts ? relativeTime(ts, Date.now()) : "");
  if (!ts) return null;
  return (
    <Text numberOfLines={1} style={{
      height: 20, lineHeight: 20, fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "normal",
      flexShrink: 0, color: palette.tertiary,
    }}>
      {label}
    </Text>
  );
}

function HoverCard({ row, workspace, dismiss }: {
  row: RefObject<View | null>;
  workspace: PluginWorkspaceSnapshot;
  dismiss: () => void;
}) {
  const { theme: { colors, fontSize }, copy, palette } = useUI();
  const card = useRef<View>(null);
  const hosts = useHosts();
  const { menuKey } = useContext(Interaction);
  const host = hosts.find(h => h.serverId === workspace.hostId);
  useLayoutEffect(() => menuKey ? dismiss() : showHoverCard(row.current, card.current, dismiss), [row, dismiss, menuKey]);
  if (menuKey) return null;
  const info = (icon: string, value: string, canCopy = true) => (
    <Pressable disabled={!canCopy} style={styles.detail} onPress={() => copy(value)}>
      {({ hovered }: Hit) => {
        const copying = hovered && canCopy;
        const color = copying ? colors.foreground : colors.foregroundMuted;
        return <>
          <Icon name={copying ? "Copy" : icon} size={12} color={color} />
          <Text numberOfLines={1} style={{
            flex: 1, minWidth: 0, fontFamily: uiFontFamily, fontWeight: "normal", fontSize: fontSize?.sm ?? 12, color,
          }}>{value}</Text>
        </>;
      }}
    </Pressable>
  );
  return (
    <View ref={card} style={[styles.floating, {
      position: "absolute", left: -9999, opacity: 0, width: 260, paddingTop: 8,
      borderColor: palette.borderAccent, backgroundColor: colors.surface1,
    }]}>
      <Text style={{ paddingHorizontal: 12, paddingBottom: 8, fontSize: fontSize?.base ?? 14,
        fontFamily: uiFontFamily, fontWeight: "normal", color: colors.foreground }}>{workspace.name}</Text>
      {workspace.diffStat && (
        <View style={styles.detail}>
          <Icon name="FileDiff" size={12} color={colors.foregroundMuted} />
          <Text style={{ fontFamily: uiFontFamily, color: colors.statusSuccess, fontSize: fontSize?.sm ?? 12 }}>
            +{workspace.diffStat.additions}
          </Text>
          <Text style={{ fontFamily: uiFontFamily, color: colors.statusDanger, fontSize: fontSize?.sm ?? 12 }}>
            −{workspace.diffStat.deletions}
          </Text>
        </View>
      )}
      {info("Server", host?.label || workspace.hostId, false)}
      {workspace.branch && info("GitBranch", workspace.branch)}
      {workspace.directory && info("Folder", workspace.directory)}
    </View>
  );
}

function InlineRename({ initial }: { initial: string }) {
  const { theme, finishEdit } = useUI();
  const inputRef = useRef<TextInput>(null);
  const done = useRef(false);
  const hasFocused = useRef(false);
  const draft = useRef(initial);
  useEffect(() => {
    let cancelled = false;
    const raf = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => {
          if (cancelled) return;
          inputRef.current?.focus();
        })
      : undefined;
    if (raf === undefined) inputRef.current?.focus();
    return () => {
      cancelled = true;
      if (raf !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, []);
  const finish = (cancel = false) => {
    if (done.current) return;
    if (finishEdit(cancel ? undefined : draft.current)) done.current = true;
  };
  return (
    <TextInput
      ref={inputRef}
      autoCapitalize="none" autoCorrect={false} spellCheck={false}
      selectTextOnFocus defaultValue={initial} accessibilityLabel="重命名工作区"
      onFocus={() => { hasFocused.current = true; }}
      onChangeText={value => { draft.current = value; }}
      onBlur={() => { if (hasFocused.current) finish(); }}
      onSubmitEditing={() => finish()}
      onKeyPress={event => { if (event.nativeEvent.key === "Escape") finish(true); }}
      style={{
        flex: 1, minWidth: 0, height: 20, margin: 0, borderWidth: 0, backgroundColor: "transparent",
        fontFamily: uiFontFamily, fontWeight: "400", includeFontPadding: false,
        color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14,
        padding: 0, borderRadius: 2, outlineColor: theme.colors.accent, outlineWidth: 1,
        outlineStyle: "solid", outlineOffset: 2,
      }}
    />
  );
}

function RowAction({ icon, label, onPress }: {
  icon: string;
  label: string;
  onPress: (x: number, y: number) => void;
}) {
  const { theme, touch, palette } = useUI();
  const size = touch ? 32 : 18;
  const button = useRef<View>(null);
  return (
    <Pressable
      ref={button} accessibilityLabel={label} accessibilityRole="button"
      onPress={e => {
        if (touch || icon === "Archive" || !button.current) return onPress(e.nativeEvent.pageX, e.nativeEvent.pageY);
        button.current.measureInWindow((x, y, w, h) => onPress(x + w, y + h + 4));
      }}
      style={({ hovered }: Hit) => [styles.center, {
        width: size, height: size, borderRadius: 4,
        marginRight: icon === "Archive" ? 8 : touch ? -14 : -7,
        backgroundColor: hovered ? palette.highlight : "transparent",
      }]}
    >
      {({ hovered }: Hit) => (
        <Icon name={icon} size={touch ? 18 : 14}
          color={hovered ? theme.colors.foreground : theme.colors.foregroundMuted} />
      )}
    </Pressable>
  );
}

const diffFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
function Trailing({ workspace: w }: { workspace: PluginWorkspaceSnapshot }) {
  const { settings, theme } = useUI();
  if (settings.trailing === "timestamp" && w.statusEnteredAt) {
    return <View style={styles.trailing}><RowTime value={w.statusEnteredAt} /></View>;
  }
  if (settings.trailing !== "diff" || !w.diffStat) return null;
  const fontSize = theme.fontSize?.sm ?? 12;
  return <View style={[styles.trailing, { flexDirection: "row", alignItems: "center", gap: 4 }]}>
    <Text style={{ fontFamily: uiFontFamily, fontSize, color: theme.colors.statusSuccess }}>+{diffFormat.format(w.diffStat.additions).toLowerCase()}</Text>
    <Text style={{ fontFamily: uiFontFamily, fontSize, color: theme.colors.statusDanger }}>-{diffFormat.format(w.diffStat.deletions).toLowerCase()}</Text>
  </View>;
}

type RowProps = { reference: WorkspaceRef; selected: boolean; drag?: Drag };

// Project the changing UI state to primitive props before the memo boundary.
// Selecting one more workspace does not redraw the other rows.
export const WorkspaceRow = memo(function WorkspaceRow(props: RowProps) {
  const { selection, menuKey, editing } = useContext(Interaction);
  const { key } = props.reference;
  return <RowContent {...props} checked={selection?.has(key)} menuHere={menuKey === key} editingHere={editing === key} />;
});

const RowContent = memo(function RowContent({ reference, selected, drag, checked, menuHere, editingHere }: RowProps & {
  checked?: boolean; menuHere: boolean; editingHere: boolean;
}) {
  const w = useWorkspace(reference);
  const branch = useWorkspaceBranch(w);
  const { theme, palette, touch, settings, openMenu, archive, canPreview, select, visit } = useUI();
  const row = useRef<View>(null);
  const [over, setOver] = useState(false);
  const [preview, setPreview] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dismiss = useCallback(() => setPreview(false), []);
  const item = useDragItem(drag, reference.key, !!w && w.archivingAt == null);
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  if (!w || w.archivingAt != null) return null;
  const label = w.name || w.title || "未命名工作区";
  const primary = settings.titleSource === "branch" ? branch ?? label : label;
  const indicator = indicatorFor(w, settings);
  const target: Target = {
    reference, label, title: w.title ?? label, isPinned: w.pinnedAt != null,
    branch, directory: w.directory, indicator, stamp: readStamp(w),
    status: w.status, statusEnteredAt: w.statusEnteredAt, lastPromptAt: w.lastPromptAt,
  };
  const selection = checked !== undefined;
  const hovered = over && !menuHere && !editingHere && !item.dragging();
  const highlighted = checked ?? selected;
  const backgroundColor = highlighted || item.lifted ? palette.selected : hovered ? palette.hover : "transparent";
  const menu = (x = 0, y = 0, alignEnd = false) => {
    if (selection || item.dragging()) return;
    dismiss();
    setOver(false);
    openMenu({ ...target, x, y, alignEnd });
  };
  const context = WEB ? {
    onContextMenu: (e: { clientX: number; clientY: number; nativeEvent?: { pointerType?: string };
      preventDefault(): void; stopPropagation(): void }) => {
      if (editingHere) return;
      e.preventDefault();
      e.stopPropagation();
      // 3858 disables the row context menu on touch. Keep real mouse right-clicks.
      const pointer = e.nativeEvent?.pointerType;
      if (pointer !== "touch" && (pointer || !touchBrowser())) menu(e.clientX, e.clientY);
    },
  } : {};
  const checkSize = touch ? 18 : 15;
  const status = (
    <View style={[styles.center, { width: touch ? 20 : 16, height: 20 }]}>
      {selection ? (
        <View style={[styles.center, {
          width: checkSize, height: checkSize, borderWidth: 1.5, borderRadius: 2,
          borderColor: checked ? theme.colors.accent : palette.borderAccent,
          backgroundColor: checked ? theme.colors.accent : "transparent",
        }]}>
          {checked && <Icon name="Check" size={11} color={theme.colors.accentForeground} />}
        </View>
      ) : <StatusMark palette={palette} touch={touch} indicator={indicator} kind={w.kind} />}
    </View>
  );
  const height = touch ? 44 : 36;
  const actionVisible = !selection && !editingHere && (hovered || touch);
  return (
    <DragSection ref={item.section} collapsable={false} onLayout={item.onLayout}
      style={item.style ? [{ paddingBottom: 2 }, item.style] : { paddingBottom: 2 }}>
      <View ref={row} {...context}
        onPointerEnter={e => {
          if (touch || e.nativeEvent.pointerType === "touch" || e.nativeEvent.buttons) return;
          clearTimeout(closeTimer.current);
          setOver(true);
          if (!selection && canPreview() && !editingHere) setPreview(true);
        }}
        onPointerLeave={() => {
          setOver(false);
          clearTimeout(closeTimer.current);
          closeTimer.current = setTimeout(dismiss, 100);
        }}
        style={{ borderRadius: 8, backgroundColor }}
      >
        {editingHere ? (
          <View style={[styles.workspace, { minHeight: height }]}>
            {status}
            <InlineRename key={reference.key} initial={target.title} />
          </View>
        ) : (
          <Pressable ref={item.handle} {...item.press}
            delayLongPress={250}
            onLongPress={!WEB && !selection ? () => {} : undefined}
            accessibilityRole={selection ? "checkbox" : "button"}
            accessibilityState={selection ? { checked } : { selected }}
            accessibilityLabel={indicator === "done" ? primary : primary + "，" + STATUS[indicator]}
            onPress={() => {
              if (item.suppressClick()) return;
              dismiss();
              if (selection) select(target);
              else visit(target);
            }}
            style={({ pressed }) => [styles.workspace, { minHeight: height, flexDirection: "column", gap: 0 },
              pressed && { backgroundColor: palette.selected }]}
          >
            <View style={{ flexDirection: "row", alignItems: "flex-start", width: "100%", gap: 8 }}>
              {status}
              <View style={{ flex: 1, minWidth: 0 }}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                  <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.rowTitle, {
                    color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14,
                    opacity: hovered || checked ? 1 : 0.76,
                  }]}>{primary}</Text>
                  <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                    <RowBadges workspace={w} />
                    {touch && !selection ? <View style={{ width: 18 }} /> :
                      <Trailing workspace={w} />}
                  </View>
                </View>
                <RowMeta workspace={w} interactive={!selection} />
              </View>
            </View>
          </Pressable>
        )}
        {actionVisible && (
          <View style={[styles.actions, { top: touch ? 6 : 8, right: 12 }]}>
            {!touch && (
              <>
                <View pointerEvents="none" ref={node => scrim(node, backgroundColor)}
                  style={{ position: "absolute", top: 0, right: -2, height: 20, width: 76 }} />
                <RowAction label={"归档 " + label} icon="Archive" onPress={() => { dismiss(); archive(target); }} />
              </>
            )}
            <RowAction label={label + " 的操作"} icon="EllipsisVertical" onPress={(x, y) => menu(x, y, true)} />
          </View>
        )}
        {preview && !touch && !selection && !menuHere && !editingHere && (
          <HoverCard row={row} workspace={w} dismiss={dismiss} />
        )}
      </View>
    </DragSection>
  );
});

export type Drag = {
  web?: ReturnType<typeof useProjectDrag>;
  native?: ReturnType<typeof useNativeDragList>;
};
export function useDragItem(drag: Drag | undefined, key?: string, visible = true) {
  const web = drag?.web;
  const section = useCallback((node: View | null) => { if (key) web?.section(key, node); }, [web, key]);
  const handle = useCallback((node: View | null) => { if (key) web?.handle(key, node); }, [web, key]);
  const native = useNativeDragItem(drag?.native, visible ? key : undefined);
  return {
    section, handle, ...native,
    dragging: () => web?.dragging() || native.lifted,
  };
}
const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  workspace: {
    flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 8, paddingRight: 12,
    paddingVertical: 8, borderRadius: 8, userSelect: "none",
  },
  rowTitle: { flex: 1, minWidth: 0, fontFamily: uiFontFamily, fontWeight: "400", lineHeight: 20 },
  trailing: { minWidth: 18, height: 20, marginRight: -2, alignItems: "flex-end" },
  actions: { position: "absolute", flexDirection: "row", alignItems: "flex-start" },
  floating: {
    borderRadius: 8, borderWidth: 1, shadowColor: "#000", shadowOpacity: 0.2,
    shadowRadius: 8, shadowOffset: { width: 0, height: 4 }, elevation: 8,
  },
  detail: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingBottom: 8 },
});
