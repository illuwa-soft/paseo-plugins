import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { readAudit } from "../shared/audit";
import { AUDIT_NOTE, countLines, eventLine, ledgerLine, RETENTION_NOTE, retentionLines, reviewLines } from "./audit-view";
import type { Line } from "./research-status-view";

type Colors = PluginSurfaceProps["theme"]["colors"];
const PAGE = 20;

function Lines({ lines, colors }: { lines: Line[]; colors: Colors }) {
  return <>{lines.map((line, index) => <Text key={index} selectable style={{ fontSize: 12, lineHeight: 18, color: colors[line.tone] }}>{line.text}</Text>)}</>;
}

function Section({ title, colors, children }: { title: string; colors: Colors; children: ReactNode }) {
  return <View style={{ gap: 2 }}>
    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>{title}</Text>
    {children}
  </View>;
}

/**
 * The audit and observation panel of one profile (#79). It only reads: the approval ledger as
 * hashes, states and times, the observation counts, the locked attempts due for review and the last
 * retention cleanup. Nothing on it changes a record or releases a lock.
 */
export function AuditPanel({ handle, colors }: { handle: string; colors: Colors }) {
  const read = useRpc(readAudit);
  const [limit, setLimit] = useState(PAGE);
  const query = useQuery({ queryKey: ["near-market", "audit", handle, limit], queryFn: () => read({ handle, limit }) });
  const result = query.data;
  return <View style={{ gap: 8, padding: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>감사 · 관측</Text>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: query.isFetching }} disabled={query.isFetching} onPress={() => { void query.refetch(); }}
        style={{ opacity: query.isFetching ? 0.55 : 1, minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{query.isFetching ? "읽는 중…" : "새로고침"}</Text>
      </Pressable>
    </View>
    <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>{AUDIT_NOTE}</Text>
    {query.isError && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusWarning }}>감사 기록을 읽지 못했습니다.</Text>}
    {result?.status === "unknown-profile" && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>설정되지 않은 프로필입니다.</Text>}
    {result?.status === "ok" && <>
      <Section title="관측 횟수" colors={colors}><Lines lines={countLines(result.counts, result.recordedSince)} colors={colors} /></Section>
      <Section title="잠긴 시도 · 재검토" colors={colors}><Lines lines={reviewLines(result.reviews)} colors={colors} /></Section>
      <Section title="보관 정리" colors={colors}>
        <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>{RETENTION_NOTE}</Text>
        <Lines lines={retentionLines(result.retention)} colors={colors} />
      </Section>
      <Section title={`승인 원장 (${Math.min(result.events.length, result.total)}/${result.total})`} colors={colors}>
        {(() => { const line = ledgerLine(result); return line ? <Lines lines={[line]} colors={colors} /> : null; })()}
        {result.total === 0 && result.ledger.state === "ok" && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>기록된 승인이 없습니다.</Text>}
        <Lines lines={result.events.map(eventLine)} colors={colors} />
        {result.events.length < result.total && limit < 500 && <Pressable accessibilityRole="button" onPress={() => setLimit(Math.min(500, limit + PAGE * 5))}
          style={{ alignSelf: "flex-start", minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
          <Text style={{ color: colors.foreground, fontWeight: "600" }}>더 보기</Text>
        </Pressable>}
      </Section>
    </>}
  </View>;
}
