import { useRpc, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { queryKey as keyFor, usageGeneration } from "./query-keys";
import { Platform, Pressable, Text, View } from "react-native";
import {
  getCliUsage,
  type CliTarget,
  type CliUsageBar,
  type CliUsageRow,
} from "../shared/cli";

const CODEX_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd"><path d="M21.55 10.004a5.416 5.416 0 00-.478-4.501c-1.217-2.09-3.662-3.166-6.05-2.66A5.59 5.59 0 0010.831 1C8.39.995 6.224 2.546 5.473 4.838A5.553 5.553 0 001.76 7.496a5.487 5.487 0 00.691 6.5 5.416 5.416 0 00.477 4.502c1.217 2.09 3.662 3.165 6.05 2.66A5.586 5.586 0 0013.168 23c2.443.006 4.61-1.546 5.361-3.84a5.553 5.553 0 003.715-2.66 5.488 5.488 0 00-.693-6.497v.001zm-8.381 11.558a4.199 4.199 0 01-2.675-.954c.034-.018.093-.05.132-.074l4.44-2.53a.71.71 0 00.364-.623v-6.176l1.877 1.069c.02.01.033.029.036.05v5.115c-.003 2.274-1.87 4.118-4.174 4.123zM4.192 17.78a4.059 4.059 0 01-.498-2.763c.032.02.09.055.131.078l4.44 2.53c.225.13.504.13.73 0l5.42-3.088v2.138a.068.068 0 01-.027.057L9.9 19.288c-1.999 1.136-4.552.46-5.707-1.51h-.001zM3.023 8.216A4.15 4.15 0 015.198 6.41l-.002.151v5.06a.711.711 0 00.364.624l5.42 3.087-1.876 1.07a.067.067 0 01-.063.005l-4.489-2.559c-1.995-1.14-2.679-3.658-1.53-5.63h.001zm15.417 3.54l-5.42-3.088L14.896 7.6a.067.067 0 01.063-.006l4.489 2.557c1.998 1.14 2.683 3.662 1.529 5.633a4.163 4.163 0 01-2.174 1.807V12.38a.71.71 0 00-.363-.623zm1.867-2.773a6.04 6.04 0 00-.132-.078l-4.44-2.53a.731.731 0 00-.729 0l-5.42 3.088V7.325a.068.068 0 01.027-.057L14.1 4.713c2-1.137 4.555-.46 5.707 1.513.487.833.664 1.809.499 2.757h.001zm-11.741 3.81l-1.877-1.068a.065.065 0 01-.036-.051V6.559c0-2.277 1.873-4.122 4.181-4.12.976 0 1.92.338 2.671.954-.034.018-.092.05-.131.073l-4.44 2.53a.71.71 0 00-.365.623l-.003 6.173v.002zm1.02-2.168L12 9.25l2.414 1.375v2.75L12 14.75l-2.415-1.375v-2.75z"/></svg>';

const ANTIGRAVITY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path transform="translate(12 12) scale(0.24) translate(-55.738 -56.945)" d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"/></svg>';

function providerSvg(target: CliTarget): { svg: string } {
  return { svg: target === "codex" ? CODEX_SVG : ANTIGRAVITY_SVG };
}

function segmentColor(
  bar: CliUsageBar,
  index: number,
  colors: PluginSidebarItemProps["theme"]["colors"],
): string {
  if (bar.pct >= 95) return colors.statusDanger;
  if (bar.pct >= 80) return colors.statusWarning;
  const lbl = bar.label.toLowerCase();
  if (lbl.includes("7d") || lbl.includes("30d") || index === 1) {
    return "#3b82f6";
  }
  return colors.accent;
}

export function SidebarUsageCard(props: PluginSidebarItemProps) {
  return <HostUsage key={props.host.id} {...props} />;
}

function HostUsage({ theme, host }: PluginSidebarItemProps) {
  const refreshing = useRef(false);
  const live = useRef(true);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const fetchUsage = useRpc(getCliUsage);
  const cache = useQueryClient();
  const toast = useToast();
  const queryKey = keyFor(host.id, "sidebar-cli-usage");
  const [hoveredTarget, setHoveredTarget] = useState<CliTarget | null>(null);
  const [pinnedTooltipTarget, setPinnedTooltipTarget] = useState<CliTarget | null>(null);
  const activeTooltipTarget = pinnedTooltipTarget ?? hoveredTarget;

  const targets: CliTarget[] = ["codex", "antigravity"];
  function empty(target: CliTarget, error?: string): CliUsageRow {
    return {
      target, label: target === "codex" ? "Codex" : "Antigravity",
      status: error ? "error" : "not_fetched", primaryPct: null,
      summaryText: error || "点击右侧刷新", error,
    };
  }
  const query = useQuery({
    queryKey,
    queryFn: () => fetchUsage({ refresh: false }),
    refetchOnWindowFocus: false,
    retry: false,
  });

  const refreshMutation = useMutation({
    networkMode: "always",
    mutationFn: async (generation: number) => {
      const valid = () => live.current && generation === usageGeneration(host.id);
      if (!valid()) return;
      await cache.cancelQueries({ queryKey });
      if (!valid()) return;
      const mergeTargetIntoCache = (
        target: CliTarget,
        data: { fetchedAt: string | null; rows: CliUsageRow[]; error?: string },
      ) => {
        const freshRow = data.rows.find((r) => r.target === target);
        if (!freshRow || !valid()) return;
        cache.setQueryData(
          queryKey,
          (prev: { fetchedAt: string | null; rows: CliUsageRow[]; error?: string } | undefined) => {
            const nextRows = targets.map(t => t === target ? freshRow :
              prev?.rows.find(r => r.target === t) ?? empty(t));
            const nextFetchedAt =
              prev?.fetchedAt && data.fetchedAt
                ? prev.fetchedAt > data.fetchedAt
                  ? prev.fetchedAt
                  : data.fetchedAt
                : data.fetchedAt ?? prev?.fetchedAt ?? null;
            return { fetchedAt: nextFetchedAt, rows: nextRows };
          },
        );
      };

      const settled = await Promise.allSettled(
        targets.map(async (target) => {
          const res = await fetchUsage({ refresh: true, target });
          if (res.error) throw new Error(res.error);
          const row = res.rows.find((r) => r.target === target);
          if (!row) throw new Error(`${target}：缺少额度数据`);
          mergeTargetIntoCache(target, res);
          if (row.status === "error") {
            throw new Error(`${row.label}：${row.error || row.summaryText}`);
          }
          return res;
        }),
      );
      const errors = settled
        .filter((s): s is PromiseRejectedResult => s.status === "rejected")
        .map((s) => (s.reason instanceof Error ? s.reason.message : String(s.reason)));
      if (errors.length === targets.length) {
        throw new Error(errors.join("；"));
      }
      return { partialError: errors.length > 0 ? errors.join("；") : undefined };
    },
    onSettled: () => { refreshing.current = false; },
    onSuccess: (res, generation) => {
      if (live.current && generation === usageGeneration(host.id) && res?.partialError) {
        toast.show(`部分额度刷新失败：${res.partialError}`, { variant: "warning" });
      }
    },
    onError: (err, generation) => {
      if (!live.current || generation !== usageGeneration(host.id)) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`刷新额度失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const busy = query.isFetching || refreshMutation.isPending;
  const cacheError = query.error?.message || query.data?.error;
  const rows = targets.map(target => cacheError ? empty(target, "缓存读取失败：" + cacheError) :
    query.data?.rows.find(r => r.target === target) ?? empty(target));

  const hoveredRow = activeTooltipTarget
    ? rows.find((r) => r.target === activeTooltipTarget) ?? null
    : null;

  const tooltipLines: string[] = hoveredRow
    ? hoveredRow.status === "available"
      ? hoveredRow.primaryPct === null && !hoveredRow.bars?.length
        ? [`${hoveredRow.label}：无可用数据`]
        : hoveredRow.resetLines && hoveredRow.resetLines.length > 0
        ? hoveredRow.resetLines
        : [hoveredRow.summaryText]
      : hoveredRow.status === "not_logged_in"
        ? [`${hoveredRow.label}：未登录`]
        : hoveredRow.status === "error"
          ? [`${hoveredRow.label}：${hoveredRow.error || "获取失败"}`]
          : [`${hoveredRow.label}：点击右侧刷新获取额度`]
    : [];

  const { colors } = theme;
  const muted = colors.foregroundMuted ?? colors.foreground;
  const web = Platform.OS === "web";

  // PhoneMoreSheet (3766) already draws separators around the footer group.
  return (
    <View
      style={web ? {
        alignSelf: "stretch",
        width: "100%",
        position: "relative",
        overflow: "visible",
        zIndex: 50,
      } : {
        alignSelf: "stretch",
        width: "100%",
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderWidth: 0,
        borderRadius: 0,
        backgroundColor: "transparent",
      }}
    >
      {web && hoveredRow && tooltipLines.length > 0 ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: "100%",
            marginBottom: 6,
            zIndex: 1000,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            shadowColor: "#000000",
            shadowOpacity: 0.14,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 2 },
            elevation: 6,
            gap: 2,
          }}
        >
          {tooltipLines.map((line, idx) => (
            <Text
              key={idx}
              style={{
                color: colors.foreground,
                fontSize: 11,
                lineHeight: 15,
              }}
            >
              {line}
            </Text>
          ))}
        </View>
      ) : null}

      <View
        style={web ? {
          alignSelf: "stretch",
          width: "100%",
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
        } : {
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: web ? 10 : 12 }}>
          {rows.map((row) => {
            const iconColor = row.status === "available" ? colors.foreground : muted;
            const isHighlighted = activeTooltipTarget === row.target;
            const bars =
              row.status === "available" && row.bars && row.bars.length > 0
                ? row.bars.slice(0, 2)
                : row.status === "available" && row.primaryPct !== null
                  ? [{ label: "额度", pct: row.primaryPct, resetText: null }]
                  : [];

            return (
              <Pressable
                key={row.target}
                accessibilityRole="button"
                accessibilityLabel={`${row.label} 额度详情`}
                accessibilityState={web ? undefined : { expanded: isHighlighted }}
                onPress={() =>
                  setPinnedTooltipTarget((cur) => (cur === row.target ? null : row.target))
                }
                onHoverIn={
                  web ? () => setHoveredTarget(row.target) : undefined
                }
                onHoverOut={
                  web
                    ? () => setHoveredTarget((cur) => (cur === row.target ? null : cur))
                    : undefined
                }
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  minHeight: web ? undefined : 36,
                  paddingVertical: web ? 2 : 6,
                  paddingHorizontal: 3,
                  marginHorizontal: -3,
                  borderRadius: 5,
                  backgroundColor: isHighlighted ? colors.surface2 : "transparent",
                }}
              >
                <Icon
                  icon={providerSvg(row.target)}
                  size={15}
                  color={iconColor}
                />
                <View
                  style={{
                    flex: 1,
                    minWidth: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  {bars.length > 0 ? (
                    bars.map((bar, idx) => {
                      const fillWidth = Math.max(0, Math.min(100, bar.pct));
                      return (
                        <View
                          key={`${bar.label}-${idx}`}
                          style={{
                            flex: 1,
                            height: 7,
                            borderRadius: 4,
                            backgroundColor: "rgba(128, 128, 128, 0.22)",
                            overflow: "hidden",
                          }}
                        >
                          <View
                            style={{
                              height: "100%",
                              width: `${fillWidth}%`,
                              borderRadius: 4,
                              backgroundColor: segmentColor(bar, idx, colors),
                            }}
                          />
                        </View>
                      );
                    })
                  ) : (
                    <View
                      style={{
                        flex: 1,
                        height: 7,
                        borderRadius: 4,
                        backgroundColor: "rgba(128, 128, 128, 0.16)",
                      }}
                    />
                  )}
                </View>
              </Pressable>
            );
          })}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新额度"
          disabled={busy}
          onPress={() => {
            if (busy || refreshing.current) return;
            refreshing.current = true;
            refreshMutation.mutate(usageGeneration(host.id));
          }}
          style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
            width: web ? 28 : 40,
            height: web ? 28 : 40,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            opacity: busy ? 0.4 : 1,
            backgroundColor: !busy && (hovered || pressed) ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="RefreshCw" size={14} color={muted} />
        </Pressable>
      </View>
      {!web && hoveredRow && tooltipLines.length > 0 ? (
        <View
          accessibilityLiveRegion="polite"
          style={{
            marginTop: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 7,
            backgroundColor: colors.surface2,
            gap: 3,
          }}
        >
          {tooltipLines.map((line, idx) => (
            <Text
              key={idx}
              style={{
                color: colors.foreground,
                fontSize: theme.fontSize?.sm ?? 12,
                lineHeight: 17,
              }}
            >
              {line}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}
