import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsInput, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { approveApproval, prepareApproval, type ApprovalApproveResult, type ApprovalPrepareResult, type ApprovalView } from "../shared/approval";
import {
  APPROVAL_NOTE, approveLines, approveRequestOf, approvalStatusLines, DEFAULT_FORM, EMPTY_APPROVE_FORM, newConnectionId, prepareMessage, previewLines,
  reentryLine, refusalLines, SLA_HINT, termsOf, type ApprovalForm, type ApproveForm,
} from "./approval-view";
import { BidSubmit } from "./submission";

type Colors = PluginSurfaceProps["theme"]["colors"];
type Prepared = Extract<ApprovalPrepareResult, { status: "prepared" }>;

/** Made once per app session; the server records it as a client-supplied connection id. */
const CONNECTION_ID = newConnectionId();

/**
 * The explicit approval of one prepared revision (#77): the operator types the amount and @handle
 * again and presses the approve button once. The server checks them with the nonce it issued to
 * this screen. The bid itself is sent only from the separate submission section below (#78), which
 * the server gates again and keeps off by default.
 */
function ApprovalRecord({ handle, hostId, prepared, colors }: { handle: string; hostId: string; prepared: Prepared; colors: Colors }) {
  const approve = useRpc(approveApproval);
  const [form, setForm] = useState<ApproveForm>(EMPTY_APPROVE_FORM);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<ApprovalView | null>(prepared.approval);
  const [result, setResult] = useState<ApprovalApproveResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reentry = reentryLine(prepared);

  async function request() {
    const built = approveRequestOf(handle, prepared, form, { serverId: hostId, connectionId: CONNECTION_ID });
    if (!built.ok) { setError(built.error); return; }
    setBusy(true);
    setError(null);
    try {
      const output = await approve(built.request);
      setResult(output);
      if (output.status === "approved") setView(output.approval);
    } catch { setError("승인 요청을 보내지 못했습니다."); }
    finally { setBusy(false); }
  }

  return <View style={{ gap: 4, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>명시 승인</Text>
    {reentry && <Text style={{ fontSize: 12, lineHeight: 18, color: colors[reentry.tone] }}>{reentry.text}</Text>}
    {approvalStatusLines(view, new Date(), prepared.preview.entriesCloseAt).map((line, index) => <Text key={index} style={{ fontSize: 12, lineHeight: 18, color: colors[line.tone] }}>{line.text}</Text>)}
    <SettingsInput label="금액 다시 입력 (USDC)" hint={`위 제안 금액을 그대로 입력합니다: ${prepared.preview.amount}`} initialValue={form.amount}
      onChangeText={(amount) => setForm((current) => ({ ...current, amount }))} />
    <SettingsInput label="@handle 다시 입력" hint={`입찰 명의를 그대로 입력합니다: @${prepared.preview.principal.handle}`} initialValue={form.principalHandle}
      onChangeText={(principalHandle) => setForm((current) => ({ ...current, principalHandle }))} />
    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{`확인 코드 만료 ${prepared.nonce.expiresAt.slice(0, 16).replace("T", " ")} UTC · 한 번만 쓸 수 있습니다`}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => { void request(); }}
        style={{ opacity: busy ? 0.55 : 1, minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{busy ? "승인 기록 중…" : "승인 기록"}</Text>
      </Pressable>
    </View>
    {error && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusWarning }}>{error}</Text>}
    {result && approveLines(result).map((line, index) => <Text key={index} accessibilityRole="alert" style={{ fontSize: 12, lineHeight: 18, color: colors[line.tone] }}>{line.text}</Text>)}
    <BidSubmit handle={handle} approvalId={prepared.approvalId} view={view} colors={colors}
      onAttempt={(attempt) => setView((current) => current && current.eventId === attempt.approvalEventId ? { ...current, state: "consumed", attemptId: attempt.attemptId } : current)} />
  </View>;
}

/**
 * Approval preparation for one ready_draft research result (#76). It asks the server to read the job
 * again and store an approved-bid-v1 candidate, shows it read-only and offers the explicit approval
 * of that revision (#77). Submitting is in its own section (#78, `./submission`).
 */
export function ApprovalPrepare({ handle, hostId, claimKey, colors }: { handle: string; hostId: string; claimKey: string; colors: Colors }) {
  const prepare = useRpc(prepareApproval);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<ApprovalForm>(DEFAULT_FORM);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ApprovalPrepareResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const update = (patch: Partial<ApprovalForm>) => setForm((current) => ({ ...current, ...patch }));

  async function request() {
    const terms = termsOf(form);
    if (!terms.ok) { setError(terms.error); return; }
    setBusy(true);
    setError(null);
    try { setResult(await prepare({ handle, claimKey, terms: terms.terms })); }
    catch { setError("승인 준비 요청을 보내지 못했습니다."); }
    finally { setBusy(false); }
  }

  const message = result ? prepareMessage(result) : null;
  return <View style={{ gap: 4 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)}>
      <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>{open ? "▾" : "▸"} 승인 준비</Text>
    </Pressable>
    {open && <View style={{ gap: 4 }}>
      <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>{APPROVAL_NOTE}</Text>
      <SettingsInput label="제안 금액 (USDC)" hint="비워 두면 운영 입력의 제안 예정액(A)을 씁니다. A와 다르면 거부합니다" initialValue={form.amount} onChangeText={(amount) => update({ amount })} />
      <SettingsInput label="SLA (초)" hint={SLA_HINT} initialValue={form.slaSeconds} onChangeText={(slaSeconds) => update({ slaSeconds })} />
      <SettingsSwitch label="검증 가능 결과 제공" value={form.verifiableOffered} onValueChange={(verifiableOffered) => update({ verifiableOffered })} />
      <SettingsInput label="quote 유효 기한 (UTC)" hint="quote 잡만 입력합니다. 예: 2026-12-20T00:00:00Z, 14일 이내" initialValue={form.validUntil} onChangeText={(validUntil) => update({ validUntil })} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => { void request(); }}
          style={{ opacity: busy ? 0.55 : 1, minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
          <Text style={{ color: colors.foreground, fontWeight: "600" }}>{busy ? "승인 후보 준비 중…" : "승인 후보 준비"}</Text>
        </Pressable>
      </View>
      {error && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusWarning }}>{error}</Text>}
      {message && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors[message.color] }}>{message.text}</Text>}
      {result && refusalLines(result).map((line, index) => <Text key={index} style={{ fontSize: 12, lineHeight: 18, color: colors[line.tone] }}>{line.text}</Text>)}
      {result?.status === "prepared" && <View style={{ gap: 2, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        {previewLines(result).map((line, index) => <Text key={index} selectable style={{ fontSize: 12, lineHeight: 18, color: colors[line.tone] }}>{line.text}</Text>)}
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>공고 원문</Text>
        {!result.preview.description
          ? <Text style={{ fontSize: 12, color: colors.statusWarning }}>원문 없음</Text>
          : <Text selectable style={{ fontSize: 12, lineHeight: 18, color: colors.foreground }}>{result.preview.description}</Text>}
        <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>제안서 (보낼 원문 그대로)</Text>
        <Text selectable style={{ fontSize: 12, lineHeight: 18, fontFamily: "monospace", color: colors.foreground }}>{result.preview.proposal}</Text>
      </View>}
      {result?.status === "prepared" && <ApprovalRecord key={result.nonce.value} handle={handle} hostId={hostId} prepared={result} colors={colors} />}
    </View>}
  </View>;
}
