import type { PluginTheme, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Animated, AppState, Platform, StyleSheet, View } from "react-native";
import { spin } from "./web";

// 2957 scopes its font rule to #root and #overlay-root. RN Web Modal (1250)
// portals to a different body child, where each Text resets its own font (265).
const defaultUiFont = "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
export const uiFontFamily = Platform.OS === "web" ? `var(--paseo-ui-font, ${defaultUiFont})` : undefined;

// 0.22.3 modules 350–352. toPluginTheme (3180) omits the derived sidebar
// surfaces, tertiary text and statusDot* palette. Index built-ins by surface0.
const BUILT_INS: Record<string, readonly [string, string, string, string, string]> = {
  "#ffffff": ["#f4f4f5", "#e5e5e6", "#d4d4d5", "#a1a1aa", "rgba(26, 26, 30, 0.09)"],
  "#181b1a": ["#141716", "#1f2120", "#282a29", "#717574", "rgba(250, 250, 250, 0.059)"],
  "#18181b": ["#131316", "#1e1e20", "#272729", "#71717a", "rgba(250, 250, 250, 0.063)"],
  "#161820": ["#121420", "#1d1e27", "#27282f", "#6b6e82", "rgba(250, 250, 250, 0.063)"],
  "#1f1f1e": ["#1a1918", "#232222", "#2c2b2b", "#78746f", "rgba(250, 250, 250, 0.055)"],
  "#282c34": ["#21252d", "#2a2d33", "#32353a", "#a0a4b2", "rgba(250, 250, 250, 0.055)"],
  "#222222": ["#222222", "#2a2a29", "#333231", "#75716a", "rgba(218, 215, 203, 0.066)"],
  "#000000": ["#000000", "#111111", "#1d1d1d", "#71717a", "rgba(250, 250, 250, 0.09)"],
};

function luminance(color: string) {
  const hex = /^#([\da-f]{3}|[\da-f]{6})(?:[\da-f]{2})?$/i.exec(color)?.[1];
  const rgb = hex
    ? (hex.length === 3 ? [...hex].map(c => c + c) : hex.match(/../g)!).map(c => parseInt(c, 16))
    : /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(color)?.slice(1).map(Number);
  if (!rgb) return undefined;
  const [r, g, b] = rgb.map(n => n / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function sidebarPalette({ colors }: PluginTheme) {
  const dark = (luminance(colors.surface0) ?? 0.18) < (luminance(colors.foreground) ?? 0.18);
  const highlight = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.06)";
  // 2774 gives contributed themes an explicit hex border and reuses it as
  // borderAccent, even when their surface0 matches a built-in theme.
  const builtIn = colors.border.startsWith("#") ? undefined : BUILT_INS[colors.surface0.toLowerCase()];
  const [surface, hover, selected, tertiary, borderFallback] = builtIn ?? [
    dark ? colors.surface0 : colors.surface2, highlight,
    dark ? "rgba(255,255,255,.14)" : "rgba(0,0,0,.12)", colors.foregroundMuted, colors.border,
  ];
  // RN Web (113) rounds rgba alpha to 2 decimals. 114 preserves CSS variables,
  // so the same Unistyles token as 1395 keeps e.g. Zinc's 0.063 border intact.
  const borderAccent = Platform.OS === "web" ? `var(--colors-border-accent, ${borderFallback})` : borderFallback;
  return {
    surface, hover, selected, tertiary, highlight, dark, borderAccent,
    // AnchoredSurface (1395) uses surface1 and shadow.md, even in dark mode.
    menuShadow: dark ? "0 4px 8px rgba(0, 0, 0, 0.20)" : "0 4px 16px rgba(0, 0, 0, 0.04)",
    running: dark ? "#5caaf6" : "#268ae0",
    success: dark ? "#35c264" : "#299f51",
    danger: dark ? "#f7796d" : "#f12e2f",
    warning: dark ? "#db932e" : "#b37824",
    muted: colors.foregroundMuted,
    base: colors.surface0,
  };
}
export type Palette = ReturnType<typeof sidebarPalette>;

// 3161/3163 use eight equal dashes and gaps on a 10px ring.
const dash = Math.PI * 4.25 / 8;
const waiting = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="butt" stroke-dasharray="${dash} ${dash}" fill="none" transform="rotate(-101.25 5 5)"/></svg>`,
};

// Share a single subscription across all visible rings. RN Web (1387) keys
// listeners by callback text. Per-row subscriptions would remove each other.
const motionListeners = new Set<() => void>();
let stopMotionWatch: (() => void) | undefined;
let reduced = true;

function notifyMotion() {
  for (const listener of motionListeners) listener();
}

function subscribeMotion(listener: () => void) {
  motionListeners.add(listener);
  if (motionListeners.size === 1) {
    let pending = true;
    const change = (enabled: boolean) => {
      pending = false;
      reduced = enabled;
      notifyMotion();
    };
    const motion = AccessibilityInfo.addEventListener("reduceMotionChanged", change);
    const visibility = AppState.addEventListener("change", notifyMotion);
    void AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (pending) change(enabled);
    }, () => {});
    stopMotionWatch = () => {
      pending = false;
      motion?.remove();
      visibility?.remove();
    };
  }
  return () => {
    motionListeners.delete(listener);
    if (!motionListeners.size) {
      stopMotionWatch?.();
      stopMotionWatch = undefined;
    }
  };
}

function moving() {
  return !reduced && AppState.currentState === "active";
}

function NativeArc({ color, animate }: { color: string; animate: boolean }) {
  const [value] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!animate) return;
    const loop = Animated.loop(Animated.timing(value, {
      duration: 900, toValue: 1, useNativeDriver: true, isInteraction: false,
      easing: t => Math.floor(t * 27) / 27,
    }));
    loop.start();
    return () => {
      loop.stop();
      value.setValue(0);
    };
  }, [value, animate]);
  return (
    <Animated.View style={[styles.rotator, { transform: [{ rotate: value.interpolate({
      inputRange: [0, 1], outputRange: ["0deg", "360deg"],
    }) }] }]}>
      <View style={[styles.ring, styles.arc, { borderTopColor: color }]} />
    </Animated.View>
  );
}

function Running({ color }: { color: string }) {
  const ref = useRef<View>(null);
  const animate = useSyncExternalStore(subscribeMotion, moving, () => false);
  useLayoutEffect(() => {
    if (Platform.OS === "web" && animate) return spin(ref.current);
  }, [animate]);
  return (
    <View style={styles.frame}>
      <View style={[styles.ring, styles.track, { borderColor: color }]} />
      {Platform.OS === "web" ? (
        <View ref={ref} style={styles.rotator}>
          <View style={[styles.ring, styles.arc, { borderTopColor: color }]} />
        </View>
      ) : (
        <NativeArc color={color} animate={animate} />
      )}
      <View style={[styles.dot, { backgroundColor: color }]} />
    </View>
  );
}

export function StatusMark({ indicator, palette: p, kind, touch }: {
  indicator: WorkspaceIndicator;
  palette: Palette;
  kind?: PluginWorkspaceSnapshot["kind"];
  touch: boolean;
}) {
  switch (indicator) {
    case "running":
      return <Running color={p.running} />;
    case "waiting":
      return <View style={styles.frame}><Icon icon={waiting} color={p.running} size={10} /></View>;
    case "needs_input":
      return (
        <Icon
          size={12}
          color={p.base}
          icon={{ svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="currentColor" stroke-width="${touch ? 1.75 : 1.5}" stroke-linecap="round"><circle cx="12" cy="12" r="10" fill="${p.warning}"/><path d="M12 8v4m0 4h.01"/></svg>` }}
        />
      );
    case "attention":
      return <View style={[styles.dot, { backgroundColor: p.success }]} />;
    case "failed":
      if (!kind) return <View style={[styles.dot, { backgroundColor: p.danger }]} />;
      return (
        <>
          <Icon name={kind === "local_checkout" ? "Monitor" : kind === "worktree" ? "FolderGit2" : "Folder"}
            size={touch ? 18 : 14} color={p.muted} />
          <View style={[styles.failure, { backgroundColor: p.danger, borderColor: p.base }]} />
        </>
      );
    case "done":
      return null;
    default:
      return null;
  }
}

const styles = StyleSheet.create({
  dot: { width: 6, height: 6, borderRadius: 3 },
  failure: {
    position: "absolute", right: 0, bottom: 0, width: 8, height: 8, borderRadius: 4, borderWidth: 1,
  },
  frame: { width: 14, height: 14, borderRadius: 7, alignItems: "center", justifyContent: "center" },
  ring: { width: 12, height: 12, borderRadius: 6, borderWidth: 1.5 },
  track: { position: "absolute", opacity: 0.3 },
  rotator: { position: "absolute", width: 12, height: 12 },
  arc: { borderColor: "transparent", opacity: 0.9 },
});
