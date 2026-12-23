import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { archiveInstant, deleteArchived, listArchived } from "../shared/archive";
import {
  batchArchiveAgents,
  listUnarchivedCandidates,
  type UnarchivedCandidate,
} from "../shared/workflow";
import { SelectionRow } from "./selection-row";
import { tabSnapshot, type LayoutResolver } from "./workspace-tabs-helper";
import { queryKey } from "./query-keys";
import { submitSerial, useBatchNotice } from "./batch";
import { useLive } from "./use-live";

type Props = PluginScreenProps & { resolveLayout: LayoutResolver };

type Session = { id: string; title: string; archivedAt: string; time: number };
const localTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

type Notice = { id: string; message: string };
function classify(id: string, ids: string[], response: {
  skipped: Notice[]; failed: Notice[]; unknown?: Notice[]; warnings?: Notice[];
}) {
  const { skipped, failed, unknown = [], warnings = [] } = response;
  if (unknown.length || ids.length + skipped.length + failed.length !== 1) {
    return { done: false, unknown: true, detail: unknown[0]?.message };
  }
  if (ids[0] === id) return { done: true, detail: warnings.map(item => item.message).join("；") };
  if (skipped[0]?.id === id) return { done: false, detail: "已跳过：" + skipped[0].message };
  if (failed[0]?.id === id) return { done: false, detail: "失败：" + failed[0].message };
  return { done: false, unknown: true };
}

function archiveDate(row: Session) {
  const { time } = row;
  return `${Number.isFinite(time) ? localTime.format(time) : "时间未知"}  ·  ${row.id.slice(0, 8)}`;
}

function Picker({ theme, host, layout, resolveLayout }: Props) {
  const live = useLive();
  const deleteKey = host.id + "/delete";
  const archiveKey = host.id + "/archive";
  const [limit, setLimit] = useState(50);
  const [scanLimit, setScanLimit] = useState(50);
  const load = useRpc(listArchived);
  const remove = useRpc(deleteArchived);
  const scanUnarchived = useRpc(listUnarchivedCandidates);
  const archiveBatch = useRpc(batchArchiveAgents);
  const toast = useToast();
  const cache = useQueryClient();
  const archivedKey = queryKey(host.id, "archived");
  const [unarchivedRows, setUnarchivedRows] = useState<UnarchivedCandidate[] | null>(null);
  const [selectedUnarchived, setSelectedUnarchived] = useState<ReadonlySet<string>>(new Set());
  const [unarchivedNotice, setUnarchivedNotice, archiving] = useBatchNotice(archiveKey);
  const list = useQuery({
    queryKey: archivedKey,
    queryFn: () => load({}),
    refetchOnWindowFocus: false,
    retry: false,
  });
  const { sessions, eligible } = useMemo(() => {
    const sessions = (list.data?.sessions ?? []).map(row => ({
      ...row, time: archiveInstant.safeParse(row.archivedAt).success ? Date.parse(row.archivedAt) : NaN,
    }));
    return { sessions, eligible: sessions.filter(row => Number.isFinite(row.time)) };
  }, [list.data]);
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(new Map());
  const [review, setReview] = useState<Session[] | null>(null);
  const [notice, setNotice, deleting] = useBatchNotice(deleteKey);
  const [currentNumber, setCurrentNumber] = useState(1);
  const inFlight = useRef(false);
  const picked = useMemo(() => eligible.filter(row => selected.get(row.id) === row.archivedAt),
    [eligible, selected]);

  const deletion = useMutation({
    networkMode: "always",
    mutationFn: (rows: Session[]) => submitSerial(deleteKey, rows, () => live.current, row => row.id,
      async (row, index) => {
        setCurrentNumber(index + 1);
        const res = await remove({ hostId: host.id, sessions: [{ id: row.id, archivedAt: row.archivedAt }] });
        return classify(row.id, res.deletedIds, res);
      }),
    onSuccess: ({ succeeded, details }, rows) => {
      if (!live.current) return;
      const summary = `已删除 ${succeeded.length} 条会话`;
      const ids = new Set(succeeded);
      toast.show(summary, { variant: details.length ? "warning" : "success" });
      setNotice([summary, ...rows.filter(r => ids.has(r.id)).map(r => `「${r.title}」`), ...details].join("\n"));
    },
    onSettled: async () => {
      if (!live.current) return cache.invalidateQueries({ queryKey: archivedKey });
      setSelected(new Map());
      setReview(null);
      try { await list.refetch(); } finally { inFlight.current = false; }
    },
    retry: false,
  });

  function selectRow(row: Session, value: boolean) {
    setSelected(current => {
      const next = new Map(current);
      if (value) next.set(row.id, row.archivedAt);
      else next.delete(row.id);
      return next;
    });
  }

  function refresh() {
    setSelected(new Map());
    setNotice("");
    void list.refetch();
  }

  const scanMutation = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      const res = await scanUnarchived({});
      const layoutOf = tabSnapshot(resolveLayout);
      let open = 0, unknown = 0, related = 0;
      const filtered = res.candidates.filter(row => {
        const state = layoutOf(row);
        if (state === "unknown") unknown++;
        else if (state === "open") open++;
        else if (row.hasParent || row.hasChildren) related++;
        else return true;
        return false;
      });
      return { filtered, open, unknown, related };
    },
    onSuccess: ({ filtered, open, unknown, related }) => {
      if (!live.current) return;
      setScanLimit(50);
      setUnarchivedRows(filtered);
      setSelectedUnarchived(new Set());
      setUnarchivedNotice(`发现 ${filtered.length} 条候选。已排除本窗口打开 ${open} 条、布局未知 ${unknown} 条、含父子关系 ${related} 条。`);
    },
    onError: (err) => {
      if (!live.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`扫描失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const batchArchiveMutation = useMutation({
    networkMode: "always",
    mutationFn: (rows: UnarchivedCandidate[]) => submitSerial(archiveKey, rows, () => live.current, row => row.id,
      async row => {
        const state = tabSnapshot(resolveLayout)(row);
        if (state !== "closed" || !row.workspaceId) {
          return { done: false, detail: state === "open" ? "已跳过，标签已重新打开。" : "已跳过，布局未知。" };
        }
        const res = await archiveBatch({ hostId: host.id, targets: [{ id: row.id, workspaceId: row.workspaceId }] });
        return classify(row.id, res.archivedIds, res);
      }),
    onSuccess: ({ succeeded, details, uncertain }) => {
      if (!live.current) return;
      const summary = `已归档 ${succeeded.length} 条会话`;
      setUnarchivedNotice([summary, ...details].join("\n"));
      toast.show(summary, { variant: details.length ? "warning" : "success" });
      const done = new Set(succeeded);
      setUnarchivedRows(prev => uncertain ? null : prev?.filter(r => !done.has(r.id)) ?? null);
      setSelectedUnarchived(new Set());
      void list.refetch();
    },
    onSettled: () => {
      inFlight.current = false;
      if (!live.current) return cache.invalidateQueries({ queryKey: archivedKey });
    },
    retry: false,
  });

  const allPicked = !picked.length ? false : picked.length === eligible.length ? true : "mixed";
  const busy = archiving || deleting ||
    deletion.isPending ||
    list.isFetching ||
    scanMutation.isPending ||
    batchArchiveMutation.isPending;
  if (list.isPending) return <Loading />;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView contentContainerStyle={{
        alignSelf: "center", width: "100%", maxWidth: 800, padding: layout.compact ? 16 : 24,
      }}>
        <SettingsSection title="清理已关闭但未归档的会话">
          <SettingsCard>
            <SettingsAction
              label={
                unarchivedRows === null
                  ? "扫描历史中已关闭但未进入归档区的会话"
                  : `扫描到 ${unarchivedRows.length} 条候选会话（已选 ${selectedUnarchived.size} 条）`
              }
              hint={batchArchiveMutation.isPending ? undefined : unarchivedNotice || undefined}
              actionLabel={scanMutation.isPending ? "扫描中…" : "扫描未归档"}
              disabled={busy}
              onPress={() => {
                scanMutation.mutate();
              }}
            />
            {unarchivedRows && unarchivedRows.length > 0 ? (
              <>
                <SettingsAction
                  label="快捷选择：仅勾选状态为 closed 且无父子关系的会话"
                  actionLabel="勾选安全项"
                  disabled={busy}
                  onPress={() => {
                    const safeIds = unarchivedRows
                      .filter((r) => r.status === "closed" && !r.hasParent && !r.hasChildren)
                      .map((r) => r.id);
                    setSelectedUnarchived(new Set(safeIds));
                  }}
                />
                <SettingsAction
                  label={`批量归档已选的 ${selectedUnarchived.size} 条会话（归档后可随时恢复）`}
                  actionLabel={batchArchiveMutation.isPending ? "归档中…" : "归档所选"}
                  disabled={busy || selectedUnarchived.size === 0}
                  onPress={() => {
                    if (inFlight.current) return;
                    inFlight.current = true;
                    batchArchiveMutation.mutate(unarchivedRows.filter(row => selectedUnarchived.has(row.id)));
                  }}
                />
              </>
            ) : null}
          </SettingsCard>
          {unarchivedRows && unarchivedRows.length > 0 ? (
            <SettingsCard>
              {unarchivedRows.slice(0, scanLimit).map((row) => {
                const tags = [row.status];
                if (row.hasParent) tags.push("子代理");
                if (row.hasChildren) tags.push("含子代理");
                if (row.updatedAt) tags.push(row.updatedAt.slice(0, 16).replace("T", " "));
                return (
                  <SelectionRow
                    key={row.id}
                    theme={theme}
                    label={row.title}
                    hint={`${tags.join(" · ")} · ${row.id.slice(0, 8)}`}
                    checked={selectedUnarchived.has(row.id)}
                    disabled={busy}
                    onChange={(checked) => {
                      setSelectedUnarchived((prev) => {
                        const next = new Set(prev);
                        if (checked) next.add(row.id);
                        else next.delete(row.id);
                        return next;
                      });
                    }}
                  />
                );
              })}
              {unarchivedRows.length > scanLimit && <SettingsAction label="较早的候选会话"
                actionLabel="加载更多" onPress={() => setScanLimit(n => n + 50)} />}
            </SettingsCard>
          ) : null}
        </SettingsSection>

        <SettingsSection title="已归档会话">
          <SettingsCard>
            <SettingsAction
              label={list.isError ? "无法读取归档" : `共 ${sessions.length} 条会话`}
              error={list.error?.message}
              actionLabel={list.isFetching ? "正在刷新…" : "刷新"}
              disabled={busy}
              onPress={refresh}
            />
            {sessions.length > 0 && (
              <SettingsAction
                label={`已选 ${picked.length} 条`}
                actionLabel="删除所选…"
                disabled={busy || list.isError || !picked.length}
                onPress={() => { setNotice(""); setReview(picked); }}
              />
            )}
          </SettingsCard>
          {notice && !deletion.isPending ? (
            <SettingsCard>
              <SettingsRow label="清理结果" hint={notice} />
            </SettingsCard>
          ) : null}
          {sessions.length > 0 && (
            <SettingsCard>
              <SelectionRow
                theme={theme}
                label="全选归档"
                checked={allPicked}
                disabled={busy || !eligible.length}
                onChange={value => setSelected(
                  value ? new Map(eligible.map(row => [row.id, row.archivedAt])) : new Map(),
                )}
              />
              {sessions.slice(0, limit).map(row => (
                <SelectionRow
                  key={row.id}
                  theme={theme}
                  label={row.title}
                  hint={archiveDate(row)}
                  checked={selected.get(row.id) === row.archivedAt}
                  disabled={busy || !Number.isFinite(row.time)}
                  onChange={value => selectRow(row, value)}
                />
              ))}
              {sessions.length > limit && <SettingsAction label="较早的归档会话"
                actionLabel="加载更多" onPress={() => setLimit(n => n + 50)} />}
            </SettingsCard>
          )}
        </SettingsSection>
      </ScrollView>
      {review && (
        <Modal
          title={`永久删除 ${review.length} 条会话？`}
          icon={<Icon name="Trash2" size={18} color={theme.colors.statusDanger} />}
          open
          onOpenChange={open => { if (!open && !inFlight.current) setReview(null); }}
        >
          <Modal.Content>
            <SettingsCard>
              {review.map(row => (
                <SettingsRow key={row.id} label={row.title} hint={archiveDate(row)} />
              ))}
            </SettingsCard>
            <SettingsCard>
              <SettingsAction
                label="删除后无法从历史记录恢复"
                actionLabel={deletion.isPending ? `正在删除 ${currentNumber}/${review.length}…` : "确认删除"}
                disabled={deletion.isPending}
                onPress={() => {
                  if (inFlight.current) return;
                  inFlight.current = true;
                  setCurrentNumber(1);
                  deletion.mutate(review);
                }}
              />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      )}
    </View>
  );
}

export function ArchiveScreen(props: Props) {
  return <Picker key={props.host.id} {...props} />;
}
