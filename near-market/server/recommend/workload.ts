import type { ProfileStatus } from "../../shared/contracts";
import type { Workload } from "./engine";

export type WorkloadSource = Pick<ProfileStatus, "bids" | "jobs" | "openBids" | "connection" | "lastPollAt" | "bidScope">;

/**
 * The agent's load for the capacity gate, from what the assignment poller last read under the
 * profile's key: pending bids and unfinished assignments. It never reads the market itself. The
 * list counts as complete only when the key's identity is verified, the last bid read succeeded and
 * is not stale, every bid's status was readable and the assignments were read in the same poll.
 */
export function workloadOf(profile: WorkloadSource | null): Workload {
  const incomplete = (reason: string): Workload => ({ complete: false, reason, items: [] });
  if (!profile) return incomplete("에이전트 입찰·배정 조회 없음");
  const scope = profile.bidScope;
  if (scope.principal !== "verified") return incomplete("에이전트 명의 미검증");
  if (scope.key !== "ready") return incomplete("에이전트 키를 읽지 못함");
  if (scope.result === "auth-failed") return incomplete("입찰 목록 조회 401/403");
  if (scope.result !== "ok") return incomplete(scope.result === null ? "입찰 목록 조회 전" : "입찰 목록 조회 실패");
  if (scope.stale || scope.lastSuccessAt === null) return incomplete("입찰 목록이 최신이 아님(stale)");
  if (profile.openBids === null) return incomplete("입찰 목록 불완전(상태 불명 또는 일부만 수신)");
  if (profile.connection !== "connected" || profile.lastPollAt === null) return incomplete("확정 배정 조회 실패");
  const items: Workload["items"] = [
    ...profile.bids.filter((row) => row.state === "pending").map((row) => ({ kind: "bid" as const, ref: row.id, jobId: row.jobId })),
    ...profile.jobs.filter((row) => row.assignmentId !== null && row.group !== "finished")
      .map((row) => ({ kind: "assignment" as const, ref: row.assignmentId ?? row.id, jobId: row.jobId })),
  ];
  // A won bid and its assignment are one job's work, counted once.
  const seen = new Set<string>();
  const unique = items.filter((item) => {
    if (item.jobId === null) return true;
    if (seen.has(item.jobId)) return false;
    seen.add(item.jobId);
    return true;
  }).sort((a, b) => (a.jobId ?? a.ref) < (b.jobId ?? b.ref) ? -1 : (a.jobId ?? a.ref) > (b.jobId ?? b.ref) ? 1 : 0);
  return { complete: true, reason: null, items: unique };
}
