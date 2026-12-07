import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { ApprovalView } from "../shared/approval";
import { readBidAttempt, submitBid, type AttemptReadResult, type AttemptView, type SubmitResult } from "../shared/submission";
import { attemptReadLines, canSubmit, SUBMIT_NOTE, submitLines, submitRequestOf } from "./submission-view";

type Colors = PluginSurfaceProps["theme"]["colors"];

/**
 * The bid submission of one approval (#78). Two buttons only: submit this approval once, and read the
 * latest attempt again; nothing else touches a bid after it is sent. The server decides
 * everything again: the switch is off by default, and a refusal sends nothing.
 */
export function BidSubmit({ handle, approvalId, view, colors, onAttempt }: {
  handle: string; approvalId: string; view: ApprovalView | null; colors: Colors; onAttempt(attempt: AttemptView): void;
}) {
  const submit = useRpc(submitBid);
  const read = useRpc(readBidAttempt);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<SubmitResult | null>(null);
  const [latest, setLatest] = useState<AttemptReadResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A second press while the first request is still out is ignored here; the server joins it anyway.
  const inFlight = useRef(false);

  const attempt = submitted?.status === "attempt" ? submitted.attempt : latest?.status === "attempt" ? latest.attempt : null;

  async function refresh() {
    setError(null);
    try {
      const output = await read({ handle, approvalId });
      setLatest(output);
      setSubmitted(null);
      if (output.status === "attempt") onAttempt(output.attempt);
    } catch { setError("제출 상태를 읽지 못했습니다."); }
  }

  async function request() {
    if (!view || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const output = await submit(submitRequestOf(handle, view));
      setSubmitted(output);
      if (output.status === "attempt") onAttempt(output.attempt);
    } catch { setError("제출 요청의 응답을 받지 못했습니다. 다시 누르지 말고 \"상태 새로고침\"으로 확인하세요."); }
    finally { inFlight.current = false; setBusy(false); }
  }

  // Reads the latest attempt when the screen opens; a restart's `submitting` attempt is only re-read, never sent.
  useEffect(() => { void refresh(); }, [handle, approvalId]);

  const enabled = !busy && canSubmit(view, attempt, new Date());
  const lines = submitted ? submitLines(submitted) : latest ? attemptReadLines(latest) : [];
  return <View style={{ gap: 4, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>입찰 제출</Text>
    <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>{SUBMIT_NOTE}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: !enabled }} disabled={!enabled} onPress={() => { void request(); }}
        style={{ opacity: enabled ? 1 : 0.55, minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{busy ? "제출 처리 중…" : "이 승인으로 입찰 제출"}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => { void refresh(); }}
        style={{ opacity: busy ? 0.55 : 1, minHeight: 30, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>상태 새로고침</Text>
      </Pressable>
    </View>
    {error && <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusWarning }}>{error}</Text>}
    {lines.map((line, index) => <Text key={index} selectable style={{ fontSize: 12, lineHeight: 18, color: colors[line.tone] }}>{line.text}</Text>)}
  </View>;
}
