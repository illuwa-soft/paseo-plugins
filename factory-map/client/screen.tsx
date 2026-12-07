import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { type EntryStatus, type InstallPlan, loadPlanRpc, type PlanEntry, type PlanResult } from "../shared/contracts";
import {
  FACTORY_MAP_TITLE,
  FAILURE_LABEL,
  formatTime,
  KIND_LABEL,
  planSections,
  shortHead,
  shortPath,
  statusCounts,
} from "./model";

export const PLAN_KEY = ["factory-map", "plan"] as const;

function makeStyles(theme: PluginTheme, compact: boolean) {
  const status: Record<EntryStatus, string> = {
    ok: theme.colors.statusSuccess,
    drift: theme.colors.statusWarning,
    missing: theme.colors.statusDanger,
    "not-link": theme.colors.statusDanger,
  };
  return {
    screen: { flex: 1, backgroundColor: theme.colors.surface0 },
    body: { padding: compact ? 12 : 24, gap: 16 },
    title: { color: theme.colors.foreground, fontSize: compact ? 18 : 22, fontWeight: "600" as const },
    section: { color: theme.colors.foreground, fontSize: 17, fontWeight: "700" as const },
    heading: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
    text: { color: theme.colors.foreground, fontSize: 13 },
    muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
    danger: { color: theme.colors.statusDanger, fontSize: 13 },
    mono: { color: theme.colors.foreground, fontSize: 12, fontFamily: "monospace" },
    row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const },
    card: {
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: compact ? 10 : 14,
      gap: 8,
    },
    tableRow: {
      flexDirection: compact ? ("column" as const) : ("row" as const),
      gap: compact ? 2 : 12,
      paddingVertical: 6,
      borderTopColor: theme.colors.border,
      borderTopWidth: 1,
    },
    cell: (flex: number) => (compact ? {} : { flex, minWidth: 0 }),
    status: (value: EntryStatus) => ({ color: status[value], fontSize: 13, fontWeight: "600" as const }),
    chip: (value: EntryStatus) => ({
      backgroundColor: theme.colors.surface2,
      borderColor: status[value],
      borderWidth: 1,
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 3,
    }),
    button: {
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 6,
      paddingHorizontal: 12,
      paddingVertical: 6,
    },
  };
}

type Styles = ReturnType<typeof makeStyles>;

/** Plain functions rather than components, so a test can walk the whole tree the screen returns. */
function entryRow(entry: PlanEntry, styles: Styles, compact: boolean) {
  return (
    <View
      key={entry.path}
      style={styles.tableRow}
      accessible
      accessibilityLabel={`${entry.path}, ${entry.status}`}
    >
      <View style={styles.cell(3)}>
        <Text style={styles.mono}>{shortPath(entry.path)}</Text>
        <Text style={styles.muted}>{KIND_LABEL[entry.kind]}</Text>
      </View>
      <Text style={[styles.mono, styles.cell(3)]}>{`${compact ? "기대 " : ""}${shortPath(entry.expected)}`}</Text>
      <Text style={[styles.mono, styles.cell(3)]}>{`${compact ? "실제 " : ""}${shortPath(entry.actual)}`}</Text>
      <Text style={[styles.status(entry.status), styles.cell(1)]}>{entry.status}</Text>
    </View>
  );
}

function headerRow(styles: Styles) {
  return (
    <View style={styles.tableRow}>
      <Text style={[styles.muted, styles.cell(3)]}>path</Text>
      <Text style={[styles.muted, styles.cell(3)]}>expected</Text>
      <Text style={[styles.muted, styles.cell(3)]}>actual</Text>
      <Text style={[styles.muted, styles.cell(1)]}>status</Text>
    </View>
  );
}

function planView(plan: InstallPlan, ranAt: string, styles: Styles, compact: boolean) {
  return (
    <>
      <View style={styles.row}>
        {statusCounts(plan.entries).map(({ status, count }) => (
          <View key={status} style={styles.chip(status)}>
            <Text style={styles.status(status)}>{`${status} ${count}`}</Text>
          </View>
        ))}
        <Text style={styles.muted}>{`전체 ${plan.entries.length}`}</Text>
      </View>
      <View style={{ gap: 2 }}>
        <Text style={styles.muted}>{`source.head ${shortHead(plan.source.head)} · ${shortPath(plan.source.checkout)}`}</Text>
        <Text style={styles.muted}>{`실행 시각 ${formatTime(ranAt)}`}</Text>
      </View>
      {planSections(plan.entries).map((section) => (
        <View key={section.id} style={{ gap: 8 }}>
          <Text style={styles.section}>{`${section.title} ${section.count}`}</Text>
          {section.groups.map((group) => (
            <View key={group.owner} style={styles.card}>
              <Text style={styles.heading}>{`${group.owner} · ${group.entries.length}개`}</Text>
              {compact ? null : headerRow(styles)}
              {group.entries.map((entry) => entryRow(entry, styles, compact))}
            </View>
          ))}
        </View>
      ))}
    </>
  );
}

function errorView(result: Extract<PlanResult, { status: "error" }>, styles: Styles) {
  return (
    <View style={styles.card}>
      <Text style={styles.danger}>{FAILURE_LABEL[result.kind]}</Text>
      <Text style={styles.mono}>{result.message}</Text>
      <Text style={styles.muted}>{`실행 시각 ${formatTime(result.ranAt)}`}</Text>
    </View>
  );
}

export function FactoryMapScreen({ theme, layout }: PluginScreenProps) {
  const styles = makeStyles(theme, layout.compact);
  const load = useRpc(loadPlanRpc);
  const query = useQuery({ queryKey: PLAN_KEY, queryFn: () => load({}) });
  const result = query.data;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.body}>
      <View style={styles.row}>
        <Text style={styles.title}>{FACTORY_MAP_TITLE}</Text>
        <Pressable style={styles.button} disabled={query.isFetching} onPress={() => void query.refetch()}>
          <Text style={styles.text}>{query.isFetching ? "읽는 중…" : "다시 읽기"}</Text>
        </Pressable>
      </View>
      <Text style={styles.muted}>설치기(install_plan.py)가 계산한 기대값과 실제 링크를 그대로 보여 줍니다. 읽기 전용입니다.</Text>
      {query.error ? <Text style={styles.danger}>{`RPC 오류: ${String(query.error)}`}</Text> : null}
      {result === undefined
        ? query.error
          ? null
          : <Text style={styles.muted}>불러오는 중…</Text>
        : result.status === "ok"
          ? planView(result.plan, result.ranAt, styles, layout.compact)
          : errorView(result, styles)}
    </ScrollView>
  );
}
