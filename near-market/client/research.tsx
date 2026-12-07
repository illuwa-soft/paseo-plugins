import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { SettingsAction, SettingsCard, SettingsInput } from "@getpaseo/plugin/client/ui";
import { amountErrorText, checkAmount } from "../shared/decimal";
import { readResearchBudget, saveResearchBudget, startResearch } from "../shared/research";
import { resumeResearch, type ResearchStatusEntry, type ResearchStatusOutput } from "../shared/research-status";
import { budgetLine, researchView, type ResearchView } from "./research-view";
import { resumeMessage, stateBadge, statusLines } from "./research-status-view";
import { ApprovalPrepare } from "./approval";
import { canPrepare } from "./approval-view";

type Colors = PluginSurfaceProps["theme"]["colors"];

/**
 * The research hand-off button of one candidate row. It asks the server to build the job's bundle and
 * start research; the server refuses unless the executor enforces every safeguard. It never bids.
 */
export function ResearchAction({ handle, jobId, colors, openAgent, onChanged }: { handle: string; jobId: string; colors: Colors; openAgent?: ((agentId: string) => void) | undefined; onChanged?: (() => void) | undefined }) {
  const start = useRpc(startResearch);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<ResearchView | null>(null);
  const [failed, setFailed] = useState(false);

  async function request() {
    setBusy(true);
    setFailed(false);
    try { setView(researchView(await start({ handle, jobId }))); onChanged?.(); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  }

  const agentId = view?.agentId ?? null;
  return <View style={{ gap: 4 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => { void request(); }}
        style={{ opacity: busy ? 0.55 : 1, minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{busy ? "조사 요청 중…" : "조사 맡기기"}</Text>
      </Pressable>
      {agentId && openAgent && <Pressable accessibilityRole="button" onPress={() => openAgent(agentId)}
        style={{ minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.accent, fontWeight: "600" }}>조사 에이전트 열기</Text>
      </Pressable>}
    </View>
    {failed && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusWarning }}>조사 요청을 보내지 못했습니다.</Text>}
    {view && <View style={{ gap: 2 }}>
      <Text accessibilityRole="alert" style={{ fontSize: 12, fontWeight: "600", color: colors[view.color] }}>{view.title}</Text>
      {view.lines.map((line, index) => <Text key={index} style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>{line}</Text>)}
    </View>}
  </View>;
}

/** The remaining pre-award research budget of a profile; without it paid research never starts. */
export function ResearchBudgetEditor({ handle, hostId, colors }: { handle: string; hostId: string; colors: Colors }) {
  const read = useRpc(readResearchBudget);
  const save = useRpc(saveResearchBudget);
  const { data, refetch } = useQuery({ queryKey: ["near-market", "research-budget", hostId, handle], queryFn: () => read({ handle }), networkMode: "always", retry: false });
  const stored = data?.status === "ok" ? data.budget : null;
  const [text, setText] = useState("");
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  async function submit() {
    const trimmed = text.trim();
    const checked = trimmed === "" ? null : checkAmount(trimmed, { allowZero: true });
    if (checked && !checked.ok) { setMessage({ ok: false, text: amountErrorText(checked.error) }); return; }
    try {
      const result = await save({ handle, remainingPreAwardBudget: checked ? checked.value : null });
      setMessage(result.status === "ok" ? { ok: true, text: "남은 선정 전 예산을 저장했습니다." } : { ok: false, text: "프로필을 찾지 못했습니다." });
      void refetch();
    } catch { setMessage({ ok: false, text: "예산을 저장하지 못했습니다." }); }
  }

  return <View style={{ gap: 4 }}>
    <Text style={{ fontSize: 12, color: stored?.remainingPreAwardBudget ? colors.foregroundMuted : colors.statusWarning }}>{budgetLine(stored)}</Text>
    <SettingsCard>
      <SettingsInput label="남은 선정 전 예산 (USDC)" hint="조사비 상한 min(5, A×10%, 남은 예산). 비워 저장하면 유료 조사를 막습니다" initialValue="" onChangeText={setText} />
      <SettingsAction label="plugin-data에 저장" actionLabel="예산 저장" onPress={() => { void submit(); }} />
    </SettingsCard>
    {message && <Text accessibilityRole="alert" style={{ fontSize: 12, color: message.ok ? colors.statusSuccess : colors.statusWarning }}>{message.text}</Text>}
  </View>;
}

/**
 * One research's state, 60-minute judgment, cost, evidence and unknowns. The only action is an
 * explicit resume of an interrupted or failed attempt; nothing here approves or submits a bid.
 */
export function ResearchStatusDetail({ handle, hostId, entry, colors, openAgent, onChanged }: {
  handle: string; hostId: string; entry: ResearchStatusEntry; colors: Colors; openAgent?: ((agentId: string) => void) | undefined; onChanged?: (() => void) | undefined;
}) {
  const resume = useRpc(resumeResearch);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; color: keyof Colors } | null>(null);
  const badge = stateBadge(entry);

  async function request() {
    setBusy(true);
    try { setMessage(resumeMessage(await resume({ handle, claimKey: entry.claimKey }))); onChanged?.(); }
    catch { setMessage({ text: "재개 요청을 보내지 못했습니다.", color: "statusWarning" }); }
    finally { setBusy(false); }
  }

  return <View style={{ gap: 2, paddingLeft: 10, borderLeftWidth: 2, borderColor: colors[badge.color] }}>
    <Text style={{ fontSize: 12, fontWeight: "600", color: colors[badge.color] }}>{badge.label}</Text>
    {statusLines(entry, new Date()).map((line, index) => <Text key={index} style={{ fontSize: 12, lineHeight: 18, color: colors[line.tone] }}>{line.text}</Text>)}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {entry.canResume && <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => { void request(); }}
        style={{ opacity: busy ? 0.55 : 1, minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{busy ? "재개 요청 중…" : "조사 재개"}</Text>
      </Pressable>}
      {entry.agentId && openAgent && <Pressable accessibilityRole="button" onPress={() => openAgent(entry.agentId!)}
        style={{ minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.accent, fontWeight: "600" }}>조사 에이전트 열기</Text>
      </Pressable>}
    </View>
    {message && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors[message.color] }}>{message.text}</Text>}
    {canPrepare(entry) && <ApprovalPrepare key={`${entry.claimKey}:${entry.attemptId}`} handle={handle} hostId={hostId} claimKey={entry.claimKey} colors={colors} />}
  </View>;
}

/** The research panel of a profile: every research it holds, newest first. */
export function ResearchPanel({ handle, hostId, output, colors, openAgent, onChanged }: {
  handle: string; hostId: string; output: ResearchStatusOutput | undefined; colors: Colors; openAgent?: ((agentId: string) => void) | undefined; onChanged?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const entries = output?.status === "ok" ? output.entries : [];
  return <View style={{ gap: 4 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{open ? "▾" : "▸"} 조사 현황 {entries.length}건</Text>
    </Pressable>
    {open && entries.length === 0 && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>맡긴 조사가 없습니다.</Text>}
    {open && entries.map((entry) => <View key={entry.claimKey} style={{ gap: 2 }}>
      <Text style={{ fontSize: 12, color: colors.foreground }}>{`jobId ${entry.jobId}`}</Text>
      <ResearchStatusDetail handle={handle} hostId={hostId} entry={entry} colors={colors} openAgent={openAgent} onChanged={onChanged} />
    </View>)}
  </View>;
}
