import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { OperatorInputsDocument } from "../shared/economics";
import { readRecommendations, type Candidate } from "../shared/recommendation";
import { JobInputsEditor, MyselfEditor } from "./inputs-editor";
import { readResearchStatus, type ResearchStatusEntry } from "../shared/research-status";
import { ResearchAction, ResearchBudgetEditor, ResearchPanel, ResearchStatusDetail } from "./research";
import { canResearch } from "./research-view";
import { entryForJob, stateBadge } from "./research-status-view";
import {
  budgetText, competitionLabel, EMPTY_RUN_NOTE, errorLabel, evidenceLine, gateLabel, headline, moneyLines, outcomeLabel, OVERLAP_NOTE, rankText,
  RECOMMENDATION_NOTE, runLines, sections, sourceLabel,
} from "./recommendation-view";

type Colors = PluginSurfaceProps["theme"]["colors"];

function Muted({ colors, children }: { colors: Colors; children: string }) {
  return <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>{children}</Text>;
}

interface InputsContext { handle: string; hostId: string; inputs: OperatorInputsDocument | null; onSaved: () => void; openAgent?: ((agentId: string) => void) | undefined; onResearch: () => void }

function CandidateRow({ row, colors, expanded, onToggle, editing, research }: { row: Candidate; colors: Colors; expanded: boolean; onToggle: () => void; editing: InputsContext; research: ResearchStatusEntry | null }) {
  const outcome = outcomeLabel(row.outcome);
  const rank = rankText(row);
  const revision = editing.inputs?.revision ?? 0;
  return <View style={{ borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, paddingHorizontal: 8, paddingVertical: 6 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={onToggle}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "700", flexShrink: 1, lineHeight: 20 }}>{expanded ? "▾" : "▸"} {row.title ?? row.jobId}</Text>
        <Text style={{ color: colors[outcome.color], backgroundColor: colors.surface0, borderRadius: 4, paddingHorizontal: 4, fontSize: 11 }}>{outcome.label}</Text>
        {rank && <Text style={{ color: colors.foreground, backgroundColor: colors.surface0, borderRadius: 4, paddingHorizontal: 4, fontSize: 11 }}>{rank}</Text>}
        {row.overlappingRangeWarning && <Text style={{ color: colors.statusWarning, fontSize: 11 }}>확실한 우열 아님</Text>}
        {research && <Text numberOfLines={1} style={{ color: colors[stateBadge(research).color], backgroundColor: colors.surface0, borderRadius: 4, paddingHorizontal: 4, fontSize: 11, flexShrink: 1 }}>{`조사 ${stateBadge(research).label}`}</Text>}
      </View>
      <Text numberOfLines={expanded ? undefined : 1} style={{ fontSize: 12, lineHeight: 20, color: colors.foregroundMuted }}>{budgetText(row)} · {headline(row)}</Text>
    </Pressable>
    {expanded && <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 8, gap: 6 }}>
      <Muted colors={colors}>{`jobId ${row.jobId} · ${row.jobKind ?? "종류 없음"} · ${row.jobStatus ?? "상태 없음"}`}</Muted>
      {row.gateResults.map((gate) => {
        const status = outcomeLabel(gate.status);
        return <View key={gate.id} style={{ paddingLeft: 10, borderLeftWidth: 2, borderColor: colors[status.color] }}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>{gateLabel(gate.id)} · <Text style={{ color: colors[status.color] }}>{status.label}</Text> · {sourceLabel(gate.source)}</Text>
          <Muted colors={colors}>{gate.reason}</Muted>
          {gate.next.length > 0 && <Muted colors={colors}>{`다음 근거: ${gate.next.join(", ")}`}</Muted>}
        </View>;
      })}
      {row.missing.length > 0 && <Muted colors={colors}>{`없는 필드: ${row.missing.map(({ field, reason }) => `${field}(${reason})`).join(", ")}`}</Muted>}
      {moneyLines(row).map((line, index) => <Text key={index} style={{ fontSize: 12, lineHeight: 18, color: colors.foreground }}>{line}</Text>)}
      <Text style={{ fontSize: 12, lineHeight: 18, color: colors[competitionLabel(row.competition).color] }}>{evidenceLine(row)}</Text>
      {row.overlappingRangeWarning && <Text style={{ fontSize: 12, lineHeight: 18, color: colors.statusWarning }}>{OVERLAP_NOTE}</Text>}
      {row.tieNote && <Muted colors={colors}>{`순위 근거: ${row.tieNote}`}</Muted>}
      {row.capacityScenario && <Muted colors={colors}>{row.capacityScenario}</Muted>}
      {canResearch(row.outcome) && <ResearchAction handle={editing.handle} jobId={row.jobId} colors={colors} openAgent={editing.openAgent} onChanged={editing.onResearch} />}
      {research && <ResearchStatusDetail handle={editing.handle} hostId={editing.hostId} entry={research} colors={colors} openAgent={editing.openAgent} onChanged={editing.onResearch} />}
      <JobInputsEditor key={`${row.jobId}:${revision}`} handle={editing.handle} jobId={row.jobId} revision={revision}
        stored={editing.inputs?.jobs[row.jobId]} colors={colors} onSaved={editing.onSaved} />
    </View>}
  </View>;
}

/** The read-only recommendation list for one profile. It has no bid action: a recommendation is not a bid approval. */
export function Recommendations({ handle, hostId, colors, openAgent }: { handle: string; hostId: string; colors: Colors; openAgent?: ((agentId: string) => void) | undefined }) {
  const read = useRpc(readRecommendations);
  const { data, isError, refetch } = useQuery({ queryKey: ["near-market", "recommendations", hostId, handle], queryFn: () => read({ handle }),
    refetchInterval: 15_000, networkMode: "always", retry: false });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [opened, setOpened] = useState<string[]>(["public:pass"]);
  const [message, setMessage] = useState<string | null>(null);
  const [myselfOpen, setMyselfOpen] = useState(false);
  const profile = data?.profiles.find((entry) => entry.handle === handle);
  const refreshing = profile?.refreshing ?? false;
  // The research status read registers returned results but never starts or resumes research, and calls no market.
  const readResearch = useRpc(readResearchStatus);
  const research = useQuery({ queryKey: ["near-market", "research-status", hostId, handle], queryFn: () => readResearch({ handle }),
    refetchInterval: 15_000, networkMode: "always", retry: false });
  const editing: InputsContext = { handle, hostId, inputs: profile?.inputs ?? null, onSaved: () => { void refetch(); }, openAgent, onResearch: () => { void research.refetch(); } };

  async function collect() {
    setMessage(null);
    try { await read({ handle, refresh: true }); await refetch(); }
    catch { setMessage("보드 수집을 요청하지 못했습니다."); }
  }

  return <View style={{ gap: 8 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>추천 후보 · @{handle}</Text>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: refreshing }} disabled={refreshing} onPress={() => { void collect(); }}
        style={{ opacity: refreshing ? 0.55 : 1, minHeight: 32, paddingHorizontal: 12, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{refreshing ? "보드 수집 중…" : "보드 다시 수집"}</Text>
      </Pressable>
    </View>
    <Muted colors={colors}>{RECOMMENDATION_NOTE}</Muted>
    {message && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{message}</Text>}
    {isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>추천 목록을 불러오지 못했습니다.</Text>}
    {profile && errorLabel(profile.error) && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{errorLabel(profile.error)}</Text>}
    {!isError && !profile?.run && <Muted colors={colors}>{data ? EMPTY_RUN_NOTE : "추천 목록을 불러오는 중…"}</Muted>}
    {profile?.run && <View style={{ gap: 2 }}>
      {runLines(profile.run).map((line, index) => <Text key={index} style={{ fontSize: 12, lineHeight: 18, color: index === 1 && !profile.run?.complete ? colors.statusWarning : colors.foregroundMuted }}>{line}</Text>)}
      {profile.evaluation && <Muted colors={colors}>{`판정 출력 hash ${profile.evaluation.outputHash.slice(0, 12)} · 기준 ${profile.evaluation.criteria ? profile.evaluation.criteria.revision : "스냅샷 없음"} · 입력 revision ${profile.evaluation.inputsRevision ?? "없음"}`}</Muted>}
    </View>}
    {profile && <View style={{ gap: 4 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: myselfOpen }} onPress={() => setMyselfOpen(!myselfOpen)}>
        <Text style={{ color: profile.inputs?.myself?.complete ? colors.foreground : colors.statusWarning, fontWeight: "600" }}>
          {myselfOpen ? "▾" : "▸"} Myself 약정 {profile.inputs?.myself?.complete ? "확인됨" : "전체 입력 확인 없음(용량 보류)"} · 입력 revision {profile.inputs?.revision ?? 0}
        </Text>
      </Pressable>
      {myselfOpen && <MyselfEditor key={profile.inputs?.revision ?? 0} handle={handle} revision={profile.inputs?.revision ?? 0}
        stored={profile.inputs?.myself} colors={colors} onSaved={editing.onSaved} />}
      <ResearchBudgetEditor handle={handle} hostId={hostId} colors={colors} />
      {research.isError && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusWarning }}>조사 현황을 불러오지 못했습니다.</Text>}
      <ResearchPanel handle={handle} hostId={hostId} output={research.data} colors={colors} openAgent={openAgent} onChanged={editing.onResearch} />
    </View>}
    {profile?.evaluation && sections(profile.evaluation).map((section) => {
      const open = opened.includes(section.key);
      return <View key={section.key} style={{ gap: 4 }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpened(open ? opened.filter((key) => key !== section.key) : [...opened, section.key])}>
          <Text style={{ color: section.color ? colors[section.color] : colors.foreground, fontWeight: "600" }}>{open ? "▾" : "▸"} {section.title}</Text>
        </Pressable>
        {open && section.rows.length === 0 && <Muted colors={colors}>해당 후보가 없습니다.</Muted>}
        {open && section.rows.map((row) => <CandidateRow key={row.jobId} row={row} colors={colors} expanded={expanded === row.jobId}
          onToggle={() => setExpanded(expanded === row.jobId ? null : row.jobId)} editing={editing} research={entryForJob(research.data, row.jobId)} />)}
      </View>;
    })}
  </View>;
}
