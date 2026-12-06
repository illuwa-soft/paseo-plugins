import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { readStatus, type Status } from "../shared/contracts";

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
  starting: "수신기 확인 중",
  "status-unavailable": "수신기 설정 조회 실패",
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

type HealthColor = "statusSuccess" | "statusWarning" | "statusDanger";
type Indicator = { color: HealthColor; label: string };

export function marketHealth(status: Status | undefined, isError: boolean) {
  if (isError || !status) {
    const unknown: Indicator = { color: "statusWarning", label: isError ? "상태 조회 실패" : "상태 확인 중" };
    return { webhook: unknown, polling: unknown, summary: unknown };
  }

  const webhookPhase = status.webhook?.phase;
  const webhook: Indicator = {
    color: webhookPhase === "listening" ? "statusSuccess"
      : webhookPhase === "off" || webhookPhase === "listen-failed" || webhookPhase === "invalid-settings" ? "statusDanger"
      : "statusWarning",
    label: webhookPhase === "listening" ? "수신 대기 (정상)" : webhookPhase ? phaseLabel(webhookPhase) : "상태 미확인",
  };

  const polling: Indicator = { color: "statusWarning", label: phaseLabel(status.phase) };
  switch (status.phase) {
    case "polling":
      if (status.lastPollAt !== null) {
        polling.color = "statusSuccess";
        polling.label = "최근 조회 성공";
      }
      break;
    case "disabled":
    case "invalid-settings":
    case "vault-locked":
    case "model-unavailable":
    case "poll-failed":
      polling.color = "statusDanger";
      break;
  }

  const summary: Indicator = webhook.color === "statusSuccess" && polling.color === "statusSuccess"
    ? { color: "statusSuccess", label: "두 채널 정상" }
    : webhook.color === "statusDanger" && polling.color === "statusDanger"
      ? { color: "statusDanger", label: "두 채널 실패 또는 꺼짐" }
      : { color: "statusWarning", label: "채널 상태 확인 필요" };
  return { webhook, polling, summary };
}

/**
 * The worker status, polled every five seconds. The screen and the sidebar row
 * share one query key, so with both on show they poll once between them, and
 * either one calling the RPC hands the daemon its SDK host connection.
 */
export function useMarketStatus() {
  const rpc = useRpc(readStatus);
  return useQuery({
    queryKey: ["near-market", "status"],
    queryFn: () => rpc({}),
    refetchInterval: 5000,
    // Let the Paseo host connection determine whether the RPC is reachable.
    networkMode: "always",
    retry: false,
  });
}
