import type { BidScope, BindingReason, JobStatus, ProfileStatus } from "../shared/contracts";

// Texts of the bid tab, worded as in the spec's user stories 1-12 (issue #69).
export const BID_TEXT = {
  needsCheck: "명의 확인 필요",
  notice: "현재 연결한 에이전트 명의의 입찰만 표시합니다. 웹에서 Myself로 넣은 입찰은 포함되지 않습니다.",
  myselfLink: "웹에서 Myself 입찰 확인",
  empty: "이 에이전트 명의의 입찰이 없습니다. Myself 입찰은 웹에서 확인하세요.",
  filteredEmpty: "이 조건에 맞는 에이전트 입찰이 없습니다.",
  myselfTitle: "Myself 입찰",
  myselfUnavailable: "조회 불가 — 현재 연결한 에이전트 키로는 Myself 입찰을 조회할 수 없습니다.",
  notConnected: "연결 안 됨",
  authFailed: "에이전트 입찰을 조회하지 못했습니다. 연결 키와 권한을 확인하세요.",
  unavailable: "입찰을 새로 불러오지 못했습니다.",
  staleTag: "오래된 정보",
  guidance: "플러그인에서 계속 추적하려면 이후 입찰은 연결된 에이전트 명의로 진행하세요. 제안서·금액·명의를 검토하고 명시 승인한 뒤 제출합니다. 기존 Myself 입찰은 웹에서 별도로 관리하세요.",
} as const;

/** The value shown where a number is unknown, so it never reads as 0. */
export const UNKNOWN_COUNT = "—";

type Tone = "statusSuccess" | "statusWarning" | "statusDanger" | "foregroundMuted";
export type Line = { text: string; tone: Tone };
export type BidFilter = "progress" | "lost" | "all";

export const bidFilterMatches = (filter: BidFilter, bid: JobStatus) =>
  filter === "all" || (filter === "lost" ? bid.result === "lost" : bid.state === "pending");

function clock(at: number): string {
  return new Date(at).toLocaleString("ko-KR", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** The scope badge: whose bids these are. A handle appears only once it has been verified. */
export function scopeBadge(scope: BidScope): Line {
  return scope.principal === "verified" && scope.handle
    ? { text: `에이전트 입찰 · @${scope.handle}`, tone: "statusSuccess" }
    : { text: `에이전트 입찰 · ${BID_TEXT.needsCheck}`, tone: "statusWarning" };
}

// Why the identity still needs a check, worded for the operator.
export const PRINCIPAL_REASON_TEXT: Record<BindingReason, string> = {
  "no-evidence": "이 키로 읽은 배정·입찰 기록에 에이전트 ID가 없습니다.",
  "evidence-mismatch": "이 키의 기록과 공개 프로필이 서로 다른 에이전트를 가리킵니다.",
  "handle-only": "공개 프로필의 handle만 일치하고 에이전트 ID는 일치하지 않습니다.",
  "profile-unavailable": "공개 프로필을 읽지 못했습니다.",
  "key-rotated": "키가 바뀌어 명의를 다시 확인해야 합니다.",
};

/** The reason line under the scope badge, or null when verified or not yet checked. */
export function principalNote(scope: BidScope): Line | null {
  if (scope.principal === "verified" || scope.principalReason === null) return null;
  return { text: `${BID_TEXT.needsCheck} — ${PRINCIPAL_REASON_TEXT[scope.principalReason]}`, tone: "statusWarning" };
}

/** The name a single bid row was placed under. */
export function rowPrincipal(principal: JobStatus["principal"], scope: BidScope): string {
  if (principal === "agent-verified" && scope.handle) return `에이전트 · @${scope.handle}`;
  if (principal === "agent-unverified") return `에이전트 · ${BID_TEXT.needsCheck}`;
  return "명의 미확인";
}

/**
 * Why the list may be missing or old. The key state comes first: with no readable key nothing
 * was asked, which is not the same as Myself bids being out of reach.
 */
export function readAlerts(scope: BidScope): Line[] {
  const lines: Line[] = [];
  if (scope.key === "missing" || scope.key === "locked") {
    lines.push({ text: `${BID_TEXT.notConnected} — ${scope.key === "locked" ? "Bitwarden 금고가 잠겨 있습니다." : "에이전트 키를 찾지 못했습니다."}`, tone: "statusDanger" });
  } else if (scope.result === "auth-failed") lines.push({ text: BID_TEXT.authFailed, tone: "statusDanger" });
  else if (scope.result === "unavailable") lines.push({ text: BID_TEXT.unavailable, tone: "statusWarning" });
  if (scope.stale && scope.lastSuccessAt !== null) {
    lines.push({ text: `${BID_TEXT.staleTag} · 마지막 성공 ${clock(scope.lastSuccessAt)}`, tone: "statusWarning" });
  }
  return lines;
}

/** The empty-list text, or null when rows are shown or no list has been read yet. */
export function emptyText(scope: BidScope, total: number, shown: number): string | null {
  if (shown > 0 || scope.lastSuccessAt === null) return null;
  return total === 0 ? BID_TEXT.empty : BID_TEXT.filteredEmpty;
}

/** Counts for the summary line; every number is unknown until a list has been read. */
export function bidCounts(profile: Pick<ProfileStatus, "bids" | "openBids" | "bidScope">) {
  const known = profile.bidScope.lastSuccessAt !== null;
  const count = (filter: BidFilter) => known ? String(profile.bids.filter((bid) => bidFilterMatches(filter, bid)).length) : UNKNOWN_COUNT;
  return {
    total: count("all"), progress: count("progress"), lost: count("lost"),
    open: profile.openBids === null ? UNKNOWN_COUNT : String(profile.openBids),
  };
}

export function countsLine(profile: Pick<ProfileStatus, "bids" | "openBids" | "bidScope">): string {
  const counts = bidCounts(profile);
  return `합계 ${counts.total} · 진행 중 ${counts.progress} · 낙찰 실패 ${counts.lost} · 대기 ${counts.open}`;
}

/** Myself bids cannot be read with an agent key, so the count is always unknown, never 0. */
export const myselfArea = { title: BID_TEXT.myselfTitle, count: UNKNOWN_COUNT, text: BID_TEXT.myselfUnavailable } as const;
