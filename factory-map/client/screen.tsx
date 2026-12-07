import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type InstallPlan, loadPlanRpc, type PlanEntry, type PlanResult } from "../shared/contracts";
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
import { makeStyles, type PanelProps, type Styles } from "./styles";
import { TriggersPanel } from "./triggers";

export const PLAN_KEY = ["factory-map", "plan"] as const;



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

/** The installer's plan: every installed link, expected against actual. */
export function InstallPlanPanel({ theme, compact }: PanelProps) {
  const styles = makeStyles(theme, compact);
  const load = useRpc(loadPlanRpc);
  const query = useQuery({ queryKey: PLAN_KEY, queryFn: () => load({}) });
  const result = query.data;

  return (
    <View style={{ gap: 16 }}>
      <View style={styles.row}>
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
          ? planView(result.plan, result.ranAt, styles, compact)
          : errorView(result, styles)}
    </View>
  );
}

export const TABS = [
  { id: "links", label: "설치 링크" },
  { id: "triggers", label: "Hub 트리거" },
] as const;
export type TabId = (typeof TABS)[number]["id"];

/** The tab survives leaving the screen and coming back; a surface remounts fresh each time. */
let lastTab: TabId = "links";

export function FactoryMapScreen({ theme, layout }: PluginScreenProps) {
  const styles = makeStyles(theme, layout.compact);
  const [tab, setTab] = useState<TabId>(lastTab);
  const choose = (next: TabId) => {
    lastTab = next;
    setTab(next);
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.body}>
      <View style={styles.row}>
        <Text style={styles.title}>{FACTORY_MAP_TITLE}</Text>
        {TABS.map((item) => (
          <Pressable
            key={item.id}
            style={styles.tab(tab === item.id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === item.id }}
            onPress={() => choose(item.id)}
          >
            <Text style={styles.tabText(tab === item.id)}>{item.label}</Text>
          </Pressable>
        ))}
      </View>
      {tab === "links" ? (
        <InstallPlanPanel theme={theme} compact={layout.compact} />
      ) : (
        <TriggersPanel theme={theme} compact={layout.compact} />
      )}
    </ScrollView>
  );
}
