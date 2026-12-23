import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { importSession, listImportable, type ImportCandidate } from "../shared/import";
import { submitSerial, useBatchNotice } from "./batch";
import { useLive } from "./use-live";
import { queryKey } from "./query-keys";
import { SelectionRow } from "./selection-row";

const pageLimits = [15, 45, 90, 200];
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function sessionKey(row: ImportCandidate) {
  return JSON.stringify([row.providerId, row.handle]);
}

function sessionHint(row: ImportCandidate, projectDirectory: string | null) {
  const time = Date.parse(row.updatedAt);
  const parts = [row.providerLabel];
  if (Number.isFinite(time)) parts.push(dateFormat.format(time));
  if (row.cwd !== projectDirectory) parts.push(row.cwd);
  return parts.join(" · ");
}

function ImportPicker({ theme, host, layout }: PluginScreenProps) {
  const live = useLive();
  const importKey = host.id + "/import";
  const refresh = useRef(true);
  const fetchSessions = useRpc(listImportable);
  const importOne = useRpc(importSession);
  const cache = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState("");
  const [page, setPage] = useState({ query: "", limit: pageLimits[0] });
  const [selected, setSelected] = useState<ReadonlyMap<string, ImportCandidate>>(new Map());
  const [message, setMessage, pending] = useBatchNotice(importKey);
  const [progress, setProgress] = useState(0);
  const submitting = useRef(false);

  useEffect(() => {
    const query = draft.trim();
    if (query === page.query) return;
    // Match the search delay used in Paseo's single-session importer.
    const timer = setTimeout(() => setPage({ query, limit: pageLimits[0] }), 200);
    return () => clearTimeout(timer);
  }, [draft, page.query]);

  const queryRoot = queryKey(host.id, "importable");
  const list = useQuery({
    queryKey: [...queryRoot, page.query, page.limit],
    queryFn: () => {
      const force = refresh.current;
      refresh.current = false;
      return fetchSessions({ ...page, refresh: force });
    },
    retry: false,
    refetchOnWindowFocus: false,
  });
  const groups = list.data?.groups ?? [];
  const visible = groups.flatMap(group => group.sessions);
  const selectedElsewhere = selected.size - visible.filter(row => selected.has(sessionKey(row))).length;
  const nextLimit = pageLimits.find(limit => limit > page.limit);

  const batch = useMutation({
    networkMode: "always",
    mutationFn: (rows: ImportCandidate[]) => submitSerial(importKey, rows, () => live.current, sessionKey,
      async (row, index) => {
        setProgress(index + 1);
        const result = await importOne({ ...row, hostId: host.id });
        if (result.unknown || (!result.agentId && !result.error)) {
          return { done: false, unknown: true, detail: result.error };
        }
        return { done: !!result.agentId, detail: result.error };
      }),
    onSuccess: ({ succeeded: imported, details, uncertain }) => {
      if (!live.current) return;
      const summary = `已导入 ${imported.length} 条会话`;
      setMessage([summary, ...details].join("\n"));
      toast.show(summary, { variant: details.length ? "warning" : "success" });
      setSelected(current => {
        const next = new Map(current);
        for (const id of imported) next.delete(id);
        if (uncertain) next.delete(uncertain);
        return next;
      });
    },
    onSettled: async () => {
      refresh.current = true;
      try { await cache.invalidateQueries({ queryKey: queryRoot }); }
      finally { submitting.current = false; }
    },
    retry: false,
  });

  function mark(rows: ImportCandidate[], checked: boolean) {
    setSelected(current => {
      const next = new Map(current);
      for (const row of rows) {
        if (checked) next.set(sessionKey(row), row);
        else next.delete(sessionKey(row));
      }
      return next;
    });
  }

  function submit() {
    if (pending || submitting.current || !selected.size) return;
    submitting.current = true;
    setMessage("");
    setProgress(1);
    batch.mutate([...selected.values()]);
  }

  const busy = pending || batch.isPending || list.isFetching || draft.trim() !== page.query;
  const horizontal = layout.compact ? 16 : 24;
  const noRows = !visible.length && !list.isError && !list.isFetching;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{
        width: "100%", alignSelf: "center", maxWidth: 800, padding: horizontal, gap: 16,
      }}>
        <SettingsCard>
          <SettingsInput label="搜索会话" placeholder="输入会话关键词"
            initialValue="" disabled={pending || batch.isPending} onChangeText={setDraft} />
          <SettingsAction
            label={list.isError ? "读取会话失败" : list.isFetching ? "正在查找会话…" : `找到 ${visible.length} 条会话`}
            error={list.error?.message} actionLabel="刷新" disabled={busy}
            onPress={() => { refresh.current = true; void list.refetch(); }} />
        </SettingsCard>
        {message && !batch.isPending ? <SettingsCard><SettingsRow label="导入结果" hint={message} /></SettingsCard> : null}
        {list.data?.errors.length ? (
          <SettingsCard><SettingsRow label="部分会话未能载入" error={list.data.errors.join("\n")} /></SettingsCard>
        ) : null}
        {noRows && <SettingsCard><SettingsRow label={page.query ? "没有匹配的会话" : "没有可导入的会话"} /></SettingsCard>}
        {groups.map(group => {
          const count = group.sessions.filter(row => selected.has(sessionKey(row))).length;
          return (
            <SettingsSection key={group.id} title={group.title}>
              <SettingsCard>
                <SelectionRow label={`全选本组 ${group.sessions.length} 条`} hint={group.directory || undefined}
                  checked={count === group.sessions.length ? true : count ? "mixed" : false}
                  disabled={busy} theme={theme} onChange={checked => mark(group.sessions, checked)} />
                {group.sessions.map(row => (
                  <SelectionRow key={sessionKey(row)} label={row.title} hint={sessionHint(row, group.directory)}
                    checked={selected.has(sessionKey(row))} disabled={busy} theme={theme}
                    onChange={checked => mark([row], checked)} />
                ))}
              </SettingsCard>
            </SettingsSection>
          );
        })}
        {list.data?.hasMore && (
          <SettingsCard>
            {nextLimit ? <SettingsAction label="较早的会话" actionLabel="加载更多" disabled={busy}
              onPress={() => setPage({ ...page, limit: nextLimit })} />
              : <SettingsRow label="已到显示上限" hint="输入关键词可查找其他会话。" />}
          </SettingsCard>
        )}
      </ScrollView>
      <View style={{ alignSelf: "center", width: "100%", maxWidth: 800,
        paddingHorizontal: horizontal, paddingVertical: 8 }}>
        <SettingsCard>
          {selectedElsewhere > 0 && !batch.isPending && (
            <SettingsAction label={`${selectedElsewhere} 条所选会话不在当前列表`}
              actionLabel="清空选择" disabled={busy} onPress={() => setSelected(new Map())} />
          )}
          <SettingsAction label={`已选 ${selected.size} 条`}
            actionLabel={batch.isPending ? `正在导入 ${progress}/${batch.variables?.length ?? 0}…` : "导入所选"}
            disabled={busy || list.isError || !selected.size} onPress={submit} />
        </SettingsCard>
      </View>
    </View>
  );
}

export function ImportScreen(props: PluginScreenProps) {
  return <ImportPicker key={props.host.id} {...props} />;
}
