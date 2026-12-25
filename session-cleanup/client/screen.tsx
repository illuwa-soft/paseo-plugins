import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type Counts, type HistoryEntry, previewRpc, reasonLabel, runNowRpc, type TreeRow } from "../shared/contracts";
import { type Filter, FILTERS, rowMark, visibleRows } from "./filter";
import { CLEANUP_TITLE, formatHours, formatTime, HISTORY_KEY, PREVIEW_KEY, useHistory, usePreview } from "./queries";

let cachedFilter: Filter = "all";

function makeStyles(theme: PluginTheme, compact: boolean) {
  return {
    screen: { flex: 1, backgroundColor: theme.colors.surface0 },
    body: { padding: compact ? 12 : 24, gap: 16 },
    title: { color: theme.colors.foreground, fontSize: compact ? 18 : 22, fontWeight: "600" as const },
    text: { color: theme.colors.foreground, fontSize: 14 },
    muted: { color: theme.colors.foregroundMuted, fontSize: 13 },
    danger: { color: theme.colors.statusDanger, fontSize: 13 },
    warning: { color: theme.colors.statusWarning, fontSize: 13 },
    row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const },
    card: {
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: compact ? 10 : 14,
      gap: 6,
    },
    button: {
      backgroundColor: theme.colors.accent,
      borderRadius: 6,
      paddingHorizontal: 12,
      paddingVertical: 8,
    },
    buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
    secondary: {
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 6,
      paddingHorizontal: 12,
      paddingVertical: 8,
    },
    chip: (active: boolean) => ({
      backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
      borderRadius: 999,
      paddingHorizontal: 12,
      paddingVertical: 4,
    }),
    chipText: (active: boolean) => ({
      color: active ? theme.colors.accentForeground : theme.colors.foreground,
      fontSize: 13,
    }),
  };
}

type Styles = ReturnType<typeof makeStyles>;

function countsLine(counts: Counts): string {
  const resume = counts.agentsResume ? ` · 재개 ${counts.agentsResume}` : "";
  return `보관: 에이전트 ${counts.agentsArchive} · 워크스페이스 ${counts.workspacesArchive}${resume}  /  유지: 에이전트 ${counts.agentsKeep} · 워크스페이스 ${counts.workspacesKeep} (📌 ${counts.pinned})`;
}

function TreeLine({ row, context, styles, compact }: { row: TreeRow; context: boolean; styles: Styles; compact: boolean }) {
  const verdict = row.result === "archive" ? "보관" : row.result === "resume" ? "재개" : "유지";
  const label = `${rowMark(row)} ${row.type === "agent" ? "🤖 " : ""}${row.name}`;
  return (
    <View
      style={{ paddingLeft: row.depth * (compact ? 12 : 20), paddingVertical: 3, opacity: context ? 0.55 : 1 }}
      accessible
      accessibilityLabel={`${row.type === "agent" ? "에이전트" : "워크스페이스"} ${row.name}, ${verdict}, ${reasonLabel(row.reason)}, ${formatHours(row.hours)}`}
    >
      <Text style={styles.text} numberOfLines={compact ? 2 : 1}>
        {label}
      </Text>
      <Text style={styles.muted}>
        {`${verdict}: ${reasonLabel(row.reason)} · ${formatHours(row.hours)}${row.kind && row.type === "workspace" ? ` · ${row.kind}` : ""}`}
      </Text>
    </View>
  );
}

function HistoryLine({ entry, styles }: { entry: HistoryEntry; styles: Styles }) {
  const outcome = { ok: "완료", partial: "일부 실패", locked: "잠김", error: "오류" }[entry.outcome];
  const failed = entry.actions.filter((action) => action.ok === false).length;
  return (
    <View style={{ paddingVertical: 4, gap: 2 }}>
      <Text style={styles.text}>
        {`${formatTime(entry.startedAt)} · ${entry.trigger === "schedule" ? "예약" : "수동"} · ${entry.mode === "execute" ? "실행" : "미리보기"} · ${outcome}`}
      </Text>
      {entry.counts ? <Text style={styles.muted}>{countsLine(entry.counts)}</Text> : null}
      {failed > 0 ? <Text style={styles.danger}>{`실패 ${failed}건`}</Text> : null}
      {entry.error ? <Text style={styles.danger}>{entry.error}</Text> : null}
    </View>
  );
}

export function CleanupScreen({ theme, layout }: PluginScreenProps) {
  const styles = useMemo(() => makeStyles(theme, layout.compact), [theme, layout.compact]);
  const [filter, setFilter] = useState<Filter>(cachedFilter);
  const [armed, setArmed] = useState(false);
  const queryClient = useQueryClient();
  const preview = usePreview();
  const history = useHistory();
  const previewCall = useRpc(previewRpc);
  const runCall = useRpc(runNowRpc);
  const refresh = useMutation({
    mutationFn: () => previewCall({ refresh: true }),
    onSuccess: (data) => queryClient.setQueryData(PREVIEW_KEY, data),
  });
  const runNow = useMutation({
    mutationFn: () => runCall({}),
    onSettled: () => {
      setArmed(false);
      void queryClient.invalidateQueries({ queryKey: HISTORY_KEY });
      void queryClient.invalidateQueries({ queryKey: PREVIEW_KEY });
    },
  });
  const mode = history.data?.mode ?? "preview";
  // `refresh` writes into the query cache, so the query alone is always the latest plan.
  const data = preview.data;
  const selectFilter = (value: Filter) => {
    cachedFilter = value;
    setFilter(value);
  };
  const pressRun = () => {
    if (mode === "execute" && !armed) {
      setArmed(true);
      return;
    }
    runNow.mutate();
  };
  const runLabel = mode === "execute" ? (armed ? "한 번 더 누르면 실제로 보관합니다" : "지금 실행 (실제 보관)") : "지금 실행 (기록만)";

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.body}>
      <View style={{ gap: 4 }}>
        <Text style={styles.title}>{CLEANUP_TITLE}</Text>
        <Text style={mode === "execute" ? styles.warning : styles.muted}>
          {mode === "execute"
            ? "실행 모드: 예약 실행이 실제로 보관합니다."
            : "미리보기 모드: 예약 실행은 계획만 기록하고 아무것도 보관하지 않습니다."}
        </Text>
        <Text style={styles.muted}>
          {`다음 예약 실행 ${formatTime(history.data?.nextRunAt ?? null)}${history.data?.running ? " · 지금 실행 중" : ""}`}
        </Text>
      </View>

      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="미리보기 실행"
          style={styles.button}
          disabled={refresh.isPending}
          onPress={() => refresh.mutate()}
        >
          <Text style={styles.buttonText}>{refresh.isPending ? "계산 중…" : "미리보기 실행"}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={runLabel}
          style={styles.secondary}
          disabled={runNow.isPending}
          onPress={pressRun}
        >
          <Text style={mode === "execute" ? styles.warning : styles.text}>{runNow.isPending ? "실행 중…" : runLabel}</Text>
        </Pressable>
      </View>

      {refresh.error || preview.error ? (
        <Text style={styles.danger}>{String(refresh.error ?? preview.error)}</Text>
      ) : null}
      {runNow.data ? (
        <Text style={styles.muted}>{`방금 실행: ${runNow.data.outcome}${runNow.data.error ? ` (${runNow.data.error})` : ""}`}</Text>
      ) : null}

      {data ? (
        <View style={{ gap: 12 }}>
          <View style={styles.card}>
            <Text style={styles.text}>{countsLine(data.counts)}</Text>
            <Text style={styles.muted}>
              {`계산 ${formatTime(data.generatedAt)} · AI 유휴 ${data.thresholds.aiIdleMinutes === null ? "끔" : `${data.thresholds.aiIdleMinutes}분`} · 고정 TTL ${data.thresholds.pinTtlHours === null ? "끔" : `${data.thresholds.pinTtlHours}시간`} · AI 오류 ${data.thresholds.aiErrorHours === null ? "끔" : `${data.thresholds.aiErrorHours}시간`} · 재개 ${data.thresholds.resume ? "켬" : "끔"}`}
            </Text>
          </View>
          <View style={styles.row}>
            {FILTERS.map((item) => (
              <Pressable
                key={item.value}
                accessibilityRole="button"
                accessibilityState={{ selected: filter === item.value }}
                style={styles.chip(filter === item.value)}
                onPress={() => selectFilter(item.value)}
              >
                <Text style={styles.chipText(filter === item.value)}>{item.label}</Text>
              </Pressable>
            ))}
          </View>
          {data.projects.map((project) => {
            const rows = visibleRows(project.rows, filter);
            if (rows.length === 0) return null;
            return (
              <View key={project.project} style={styles.card}>
                <Text style={[styles.text, { fontWeight: "600" }]}>{`📁 ${project.project}`}</Text>
                <Text style={styles.muted}>{countsLine(project.counts)}</Text>
                {rows.map(({ row, context }) => (
                  <TreeLine key={`${row.type}:${row.id}`} row={row} context={context} styles={styles} compact={layout.compact} />
                ))}
              </View>
            );
          })}
        </View>
      ) : preview.isLoading ? (
        <Text style={styles.muted}>미리보기를 계산하는 중입니다…</Text>
      ) : null}

      <View style={styles.card}>
        <Text style={[styles.text, { fontWeight: "600" }]}>최근 실행</Text>
        {history.data && history.data.entries.length > 0 ? (
          history.data.entries.map((entry) => <HistoryLine key={entry.id} entry={entry} styles={styles} />)
        ) : (
          <Text style={styles.muted}>아직 기록이 없습니다.</Text>
        )}
      </View>
    </ScrollView>
  );
}
