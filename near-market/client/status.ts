import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { readStatus } from "../shared/contracts";

export const MARKET_SCREEN_ID = "market";
export const MARKET_TITLE = "NEAR Market";

// Display labels for phase values written by server/poller.ts and server/assignment.ts.
const phaseLabels: Record<string, string> = {
  "waiting-for-host": "호스트 연결 대기",
  "invalid-settings": "설정 오류",
  disabled: "꺼짐",
  polling: "조회 중",
  "vault-locked": "Bitwarden 잠김",
  "model-unavailable": "모델 확인 불가",
  "poll-failed": "조회 실패",
  intent: "생성 준비",
  created: "생성됨",
  active: "작업 중",
  submitting: "제출 중",
  submitted: "제출 완료",
  uncertain: "확인 필요",
  blocked: "중단됨",
  // Webhook listener phases and request results from server/webhook.ts.
  off: "꺼짐",
  listening: "수신 대기",
  "listen-failed": "포트 열기 실패",
  ok: "처리 완료",
  duplicate: "중복 전달",
  pending: "polling 대기",
  attention: "확인 필요",
  ping: "Ping 응답",
  "unknown-handle": "모르는 handle",
  method: "허용하지 않는 메서드",
  "too-large": "크기 초과",
  unsigned: "서명 없음",
  timestamp: "시각 범위 밖",
  signature: "서명 불일치",
  "invalid-request": "잘못된 요청",
  "settings-invalid": "설정 오류",
  "secret-unavailable": "Secret 항목 없음",
  "host-unavailable": "호스트 연결 대기",
  "processing-failed": "처리 실패",
};

// Unknown phases fall back to the raw value so new server phases stay visible.
export function phaseLabel(phase: string): string {
  return phaseLabels[phase] ?? phase;
}

// Worker phases that need the user's attention; the sidebar badge turns to the warning colour for them.
const attentionPhases = new Set(["invalid-settings", "vault-locked", "model-unavailable", "poll-failed"]);

export function needsAttention(phase: string): boolean {
  return attentionPhases.has(phase);
}

/**
 * The worker status, polled every five seconds. The screen and the sidebar row
 * share one query key, so with both on show they poll once between them, and
 * either one calling the RPC hands the daemon its SDK host connection.
 */
export function useMarketStatus() {
  const rpc = useRpc(readStatus);
  return useQuery({ queryKey: ["near-market", "status"], queryFn: () => rpc({}), refetchInterval: 5000 });
}
