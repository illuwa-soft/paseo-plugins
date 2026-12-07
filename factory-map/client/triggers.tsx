import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { loadTriggersRpc, type SideResult, type TriggerField, type TriggerRow, type TriggersResult } from "../shared/contracts";
import { formatTime } from "./model";
import { makeStyles, type PanelProps, type Styles } from "./styles";
import {
  driftLabel,
  FIELD_LABEL,
  fieldText,
  hasDrift,
  orderRows,
  SIDE_FAILURE_LABEL,
  sideLine,
  triggerCounts,
  visibleFields,
} from "./trigger-model";

export const TRIGGERS_KEY = ["factory-map", "triggers"] as const;

const PANEL_NOTE =
  "저장소의 .paseo/triggers YAML과 운영 Hub export를 나란히 비교합니다. 읽기 전용이며 프롬프트 본문은 개요만 보여 줍니다.";

/** Plain functions rather than components, so a test can walk the whole tree the panel returns. */
function fieldRow(row: TriggerRow, field: TriggerField, styles: Styles, compact: boolean) {
  const drifting = row.drift.includes(field);
  const label = styles[drifting ? "warning" : "muted"];
  return (
    <View key={field} style={[styles.tableRow, drifting ? styles.driftCell : {}]}>
      <Text style={[label, styles.cell(1)]}>{`${FIELD_LABEL[field]}${drifting ? " ≠" : ""}`}</Text>
      <Text style={[styles.mono, styles.cell(3)]}>{`${compact ? "저장소 " : ""}${fieldText(row.repo, field)}`}</Text>
      <Text style={[styles.mono, styles.cell(3)]}>{`${compact ? "운영 " : ""}${fieldText(row.hub, field)}`}</Text>
    </View>
  );
}

function refsView(row: TriggerRow, styles: Styles) {
  if (row.refs.length === 0) return null;
  return (
    <View style={{ gap: 2 }}>
      <Text style={styles.muted}>{`~/ 참조 ${row.refs.length}개 (운영에서 켜진 프롬프트)`}</Text>
      {row.refs.map((ref) => (
        <View key={ref.path} style={styles.row} accessible accessibilityLabel={`${ref.path}, ${ref.exists ? "있음" : "없음"}`}>
          <Text style={ref.exists ? styles.success : styles.danger}>{ref.exists ? "있음" : "없음"}</Text>
          <Text style={styles.mono}>{ref.path}</Text>
        </View>
      ))}
    </View>
  );
}

function triggerCard(row: TriggerRow, compared: boolean, expanded: boolean, styles: Styles, compact: boolean) {
  const badge = driftLabel(row, compared);
  return (
    <View key={row.name} style={styles.card} accessible accessibilityLabel={`${row.name}, ${badge}`}>
      <View style={styles.row}>
        <Text style={styles.heading}>{row.name}</Text>
        <Text style={hasDrift(row) ? styles.warning : styles.muted}>{badge}</Text>
      </View>
      {compact ? null : (
        <View style={styles.tableRow}>
          <Text style={[styles.muted, styles.cell(1)]}>필드</Text>
          <Text style={[styles.muted, styles.cell(3)]}>저장소</Text>
          <Text style={[styles.muted, styles.cell(3)]}>운영</Text>
        </View>
      )}
      {visibleFields(row, expanded).map((field) => fieldRow(row, field, styles, compact))}
      {refsView(row, styles)}
    </View>
  );
}

function sideError(label: string, side: SideResult, styles: Styles) {
  if (side.status === "ok") return null;
  return (
    <View key={label} style={styles.card}>
      <Text style={styles.danger}>{`${label}: ${SIDE_FAILURE_LABEL[side.kind]}`}</Text>
      <Text style={styles.mono}>{side.message}</Text>
    </View>
  );
}

export function triggersView(result: TriggersResult, expanded: boolean, styles: Styles, compact: boolean) {
  const counts = triggerCounts(result.triggers);
  const chips = [
    `전체 ${counts.total}`,
    `drift ${result.compared ? counts.drift : "-"}`,
    `저장소 켜짐 ${counts.repoEnabled}`,
    `운영 켜짐 ${counts.hubEnabled}`,
    `없는 참조 ${counts.missingRefs}`,
  ];
  return (
    <>
      <View style={styles.row}>
        {chips.map((chip) => (
          <Text key={chip} style={styles.text}>
            {chip}
          </Text>
        ))}
      </View>
      <View style={{ gap: 2 }}>
        <Text style={styles.muted}>{sideLine("저장소", result.repo)}</Text>
        <Text style={styles.muted}>{sideLine("운영", result.hub)}</Text>
        <Text style={styles.muted}>{`실행 시각 ${formatTime(result.ranAt)}`}</Text>
      </View>
      {sideError("저장소", result.repo, styles)}
      {sideError("운영", result.hub, styles)}
      {result.compared ? null : <Text style={styles.warning}>한쪽을 읽지 못해 drift를 판정하지 않았습니다.</Text>}
      {orderRows(result.triggers).map((row) => triggerCard(row, result.compared, expanded, styles, compact))}
    </>
  );
}

/** Hub triggers: the repository's YAML against the running Hub's export, field by field. */
export function TriggersPanel({ theme, compact }: PanelProps) {
  const styles = makeStyles(theme, compact);
  const load = useRpc(loadTriggersRpc);
  const query = useQuery({ queryKey: TRIGGERS_KEY, queryFn: () => load({}) });
  const [expanded, setExpanded] = useState(false);
  const result = query.data;

  return (
    <View style={{ gap: 16 }}>
      <View style={styles.row}>
        <Pressable style={styles.button} disabled={query.isFetching} onPress={() => void query.refetch()}>
          <Text style={styles.text}>{query.isFetching ? "읽는 중…" : "다시 읽기"}</Text>
        </Pressable>
        <Pressable style={styles.button} onPress={() => setExpanded(!expanded)}>
          <Text style={styles.text}>{expanded ? "차이 나는 필드만" : "모든 필드 보기"}</Text>
        </Pressable>
      </View>
      <Text style={styles.muted}>{PANEL_NOTE}</Text>
      {query.error ? <Text style={styles.danger}>{`RPC 오류: ${String(query.error)}`}</Text> : null}
      {result === undefined
        ? query.error
          ? null
          : <Text style={styles.muted}>불러오는 중…</Text>
        : triggersView(result, expanded, styles, compact)}
    </View>
  );
}
