import { isValidElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { MYSELF_BIDS_URL, readDashboard, type BidScope, type Dashboard, type JobStatus } from "../shared/contracts";
import { MarketScreen, pageRows } from "./screen";

const mocks = vi.hoisted(() => ({ data: undefined as Dashboard | undefined, read: vi.fn(), openExternalUrl: vi.fn(async (_url: string) => {}) }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()] }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: (contract: unknown) => contract === readDashboard ? mocks.read : vi.fn(), openExternalUrl: mocks.openExternalUrl }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: mocks.data, refetch: vi.fn() }) }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({ Icon: "Icon" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));

type Props = { principal?: string; job?: JobStatus; children?: unknown; title?: string; session?: () => void; market?: () => void; disabled?: boolean; compact?: boolean; onSelect?: () => void; onPress?: () => void; selected?: boolean; primary?: boolean; profile?: { handle: string } };
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}
const okScope: BidScope = { scope: "agent", principal: "needs-check", handle: null, principalReason: null, result: "ok", key: "ready", lastSuccessAt: 1, stale: false };
/** The strings drawn directly by each element, joined per element. */
function texts(nodes: ReactElement<Props>[]): string[] {
  return nodes.map(({ props }) => (Array.isArray(props.children) ? props.children : [props.children])
    .filter((child) => typeof child === "string" || typeof child === "number").join("")).filter(Boolean);
}
function screen(compact: boolean, navigation?: PluginSurfaceProps["navigation"], hostId = "host", multiple = false, count = 2, grouped = false) {
  const job: JobStatus = {
    id: "job", jobId: "job", assignmentId: "assignment", title: "작업", amount: null, bid: null, result: "assigned", state: "in_progress",
    group: "progress", round: 1, changes: 0, testRun: true, autoAcceptAt: null, agentId: "agent-1", workspaceId: "ws_1",
    canRework: false, history: [],
  };
  mocks.data = { profiles: [{
    handle: "illuwa-soft", category: "", phase: "polling", lastPollAt: null, nextPollAt: null, querying: false,
    connection: "connected", bidScope: okScope, bids: Array.from({ length: count }, (_, n) => ({ ...job, id: `bid-${n}`, assignmentId: null, state: n === count - 1 ? "rejected" : "pending", result: n === count - 1 ? "lost" : null })), openBids: count - 1, workspaceId: "ws_1", jobs: Array.from({ length: count }, (_, n) => ({ ...job, id: `assignment-${n}`, group: grouped ? (["action", "progress", "finished"] as const)[n % 3]! : job.group, agentId: n === 0 ? job.agentId : null })),
  }] };
  if (multiple) mocks.data.profiles.push({ ...mocks.data.profiles[0]!, handle: "second-profile" });
  return elements(MarketScreen({
    host: { id: hostId, label: "Host" },
    theme: { colors: {} } as PluginSurfaceProps["theme"],
    layout: { compact, platform: "web" },
    ...(navigation && { navigation }),
  }));
}
it("opens the assignment agent through the host navigation SDK", () => {
  const openAgent = vi.fn();
  const rows = screen(false, { openAgent, openWorkspace: vi.fn() }).filter(({ props }) => props.job?.assignmentId);
  expect(rows).toHaveLength(2);
  rows[0]?.props.session?.();
  expect(openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-1", serverId: "host" });
  expect(rows[1]?.props.session).toBeUndefined();
});
it("exposes the Market browser action only when the SDK supports it", () => {
  expect(screen(false).some(({ props }) => props.market)).toBe(false);
  const openBrowser = vi.fn();
  const row = screen(true, { openAgent: vi.fn(), openWorkspace: vi.fn(), openBrowser }).find(({ props }) => props.market && props.job?.assignmentId);
  expect(row?.props.compact).toBe(true);
  row?.props.market?.();
  expect(openBrowser).toHaveBeenCalledWith({ workspaceId: "ws_1", serverId: "host", url: "https://market.near.ai/hiring/jobs/job" });
});

it("restores profile and filter after a screen remount, separately for each host", () => {
  const host = "selection-host";
  screen(false, undefined, host, true).find(({ props }) => props.profile?.handle === "second-profile")?.props.onSelect?.();
  const returned = screen(false, undefined, host, true);
  expect(returned.find(({ props }) => props.profile?.handle === "second-profile")?.props.selected).toBe(true);
  returned.filter(({ props }) => props.title === "진행 중").at(-1)?.props.onPress?.();
  const filtered = screen(false, undefined, host, true);
  expect(filtered.filter(({ props }) => props.title === "진행 중").at(-1)?.props.primary).toBe(true);
  expect(filtered.find(({ props }) => props.profile?.handle === "second-profile")?.props.selected).toBe(true);
  const otherHost = screen(false, undefined, "other-host", true);
  expect(otherHost.filter(({ props }) => props.title === "전체").at(-1)?.props.primary).toBe(true);
  expect(otherHost.find(({ props }) => props.profile?.handle === "illuwa-soft")?.props.selected).toBe(true);
});

it("pages eight rows and clamps empty, negative and out-of-range pages", () => {
  expect(pageRows([], 9)).toEqual({ rows: [], page: 1, pages: 1 });
  expect(pageRows([1, 2], -1)).toEqual({ rows: [1, 2], page: 1, pages: 1 });
  expect(pageRows(Array.from({ length: 17 }, (_, i) => i), 2)).toEqual({ rows: [8, 9, 10, 11, 12, 13, 14, 15], page: 2, pages: 3 });
  expect(pageRows(Array.from({ length: 9 }, (_, i) => i), 10)).toEqual({ rows: [8], page: 2, pages: 2 });
});
it("restores independent bid and assignment pages and resets only the changed tab", () => {
  const host = "paging-host";
  const render = () => screen(false, undefined, host, false, 18);
  const next = (index: number) => render().filter(({ props }) => props.title === "다음")[index]?.props.onPress?.();
  next(0);
  expect(render().filter(({ props }) => props.job && !props.job.assignmentId).map(({ props }) => props.job?.id)).toEqual(Array.from({ length: 8 }, (_, n) => `bid-${n + 8}`));
  expect(render().filter(({ props }) => props.job?.assignmentId)).toHaveLength(8);
  next(1); next(1);
  expect(render().filter(({ props }) => props.job?.assignmentId).map(({ props }) => props.job?.id)).toEqual(["assignment-16", "assignment-17"]);
  render().filter(({ props }) => props.title === "진행 중").at(-1)?.props.onPress?.();
  expect(render().filter(({ props }) => props.job?.assignmentId)[0]?.props.job?.id).toBe("assignment-0");
  expect(render().filter(({ props }) => props.job && !props.job.assignmentId)[0]?.props.job?.id).toBe("bid-8");
  render().find(({ props }) => props.title === "낙찰 실패")?.props.onPress?.();
  expect(render().filter(({ props }) => props.job && !props.job.assignmentId).map(({ props }) => props.job?.id)).toEqual(["bid-17"]);
  render().filter(({ props }) => props.title === "전체")[0]?.props.onPress?.();
  expect(render().filter(({ props }) => props.job && !props.job.assignmentId)[0]?.props.job?.id).toBe("bid-0");
});
it("keeps page selections separate for each profile and host", () => {
  const host = "profile-pages";
  const render = () => screen(false, undefined, host, true, 10);
  render().filter(({ props }) => props.title === "다음").at(-1)?.props.onPress?.();
  render().find(({ props }) => props.profile?.handle === "second-profile")?.props.onSelect?.();
  expect(render().filter(({ props }) => props.job?.assignmentId)[0]?.props.job?.id).toBe("assignment-0");
  render().find(({ props }) => props.profile?.handle === "illuwa-soft")?.props.onSelect?.();
  expect(render().filter(({ props }) => props.job?.assignmentId)[0]?.props.job?.id).toBe("assignment-8");
  expect(screen(false, undefined, "fresh-pages", true, 10).filter(({ props }) => props.job?.assignmentId)[0]?.props.job?.id).toBe("assignment-0");
});

it("filters action, progress and finished assignments without changing the bid tab", () => {
  const render = () => screen(false, undefined, "groups-host", false, 9, true);
  for (const [title, group] of [["조치 필요", "action"], ["진행 중", "progress"], ["끝남", "finished"]]) {
    render().filter(({ props }) => props.title === title).at(-1)?.props.onPress?.();
    const rows = render().filter(({ props }) => props.job?.assignmentId);
    expect(rows).toHaveLength(3);
    expect(rows.every(({ props }) => props.job?.group === group)).toBe(true);
    expect(render().filter(({ props }) => props.job && !props.job.assignmentId)).toHaveLength(8);
  }
  render().filter(({ props }) => props.title === "전체").at(-1)?.props.onPress?.();
  expect(render().filter(({ props }) => props.job?.assignmentId)).toHaveLength(8);
});

function bidScreen(profiles: { handle: string; bidScope: BidScope; bids: JobStatus[]; openBids: number | null }[], hostId: string) {
  mocks.data = { profiles: profiles.map((profile) => ({
    category: "", phase: "polling", lastPollAt: null, nextPollAt: null, querying: false, connection: "connected",
    workspaceId: null, jobs: [], ...profile,
  })) };
  return elements(MarketScreen({ host: { id: hostId, label: "Host" }, theme: { colors: {} } as PluginSurfaceProps["theme"], layout: { compact: false, platform: "web" } }));
}
const bidRow = (id: string, state: string, result: JobStatus["result"] = null): JobStatus => ({
  id, jobId: `job-${id}`, assignmentId: null, title: id, amount: null, bid: { at: 1, amount: { value: "5", token: null } }, result, state,
  group: state === "pending" ? "progress" : "finished", round: null, changes: 0, testRun: false, autoAcceptAt: null, agentId: null,
  workspaceId: null, canRework: false, history: [], principal: "agent-unverified",
});

it("states the agent-only scope, Myself as unreadable with —, the guidance, and opens the Myself web page", () => {
  const nodes = bidScreen([{ handle: "illuwa-soft", bidScope: okScope, bids: [bidRow("a", "pending")], openBids: 1 }], "scope-host");
  const shown = texts(nodes);
  expect(shown).toContain("에이전트 입찰 · 명의 확인 필요");
  expect(shown).toContain("현재 연결한 에이전트 명의의 입찰만 표시합니다. 웹에서 Myself로 넣은 입찰은 포함되지 않습니다.");
  expect(shown).toContain("Myself 입찰 · —");
  expect(shown).not.toContain("Myself 입찰 · 0");
  expect(shown).toContain("조회 불가 — 현재 연결한 에이전트 키로는 Myself 입찰을 조회할 수 없습니다.");
  expect(shown).toContain("플러그인에서 계속 추적하려면 이후 입찰은 연결된 에이전트 명의로 진행하세요. 제안서·금액·명의를 검토하고 명시 승인한 뒤 제출합니다. 기존 Myself 입찰은 웹에서 별도로 관리하세요.");
  // The configured handle is not a verified identity, so the bid heading never shows it.
  expect(shown).not.toContain("입찰 · @illuwa-soft");
  expect(nodes.find(({ props }) => props.job?.id === "a")?.props.principal).toBe("에이전트 · 명의 확인 필요");
  nodes.find(({ props }) => props.title === "웹에서 Myself 입찰 확인")?.props.onPress?.();
  expect(mocks.openExternalUrl).toHaveBeenCalledExactlyOnceWith(MYSELF_BIDS_URL);
  expect(MYSELF_BIDS_URL).toBe("https://market.near.ai/building/bids");
});

it("tells an empty agent list apart from a filter with no matches", () => {
  const empty = texts(bidScreen([{ handle: "p", bidScope: okScope, bids: [], openBids: 0 }], "empty-host"));
  expect(empty).toContain("이 에이전트 명의의 입찰이 없습니다. Myself 입찰은 웹에서 확인하세요.");
  // The default bid filter shows pending bids, and the only bid was rejected.
  const filtered = texts(bidScreen([{ handle: "p", bidScope: okScope, bids: [bidRow("r", "rejected", "lost")], openBids: 0 }], "filter-host"));
  expect(filtered).toContain("이 조건에 맞는 에이전트 입찰이 없습니다.");
  expect(filtered).not.toContain("이 에이전트 명의의 입찰이 없습니다. Myself 입찰은 웹에서 확인하세요.");
});

it("shows a failed first read as an error with unknown counts, not as an empty list", () => {
  const shown = texts(bidScreen([{ handle: "p", bidScope: { ...okScope, result: "auth-failed", lastSuccessAt: null }, bids: [], openBids: null }], "auth-host"));
  expect(shown).toContain("에이전트 입찰을 조회하지 못했습니다. 연결 키와 권한을 확인하세요.");
  expect(shown).toContain("합계 — · 진행 중 — · 낙찰 실패 — · 대기 —");
  expect(shown.some((text) => text.startsWith("이 에이전트 명의의 입찰이 없습니다"))).toBe(false);
});

it("keeps stale rows on show with the old-information tag after a failed refresh", () => {
  const scope: BidScope = { ...okScope, result: "unavailable", stale: true, lastSuccessAt: Date.UTC(2026, 11, 7, 1, 2) };
  const nodes = bidScreen([{ handle: "p", bidScope: scope, bids: [bidRow("s", "pending")], openBids: 1 }], "stale-host");
  const shown = texts(nodes);
  expect(shown).toContain("입찰을 새로 불러오지 못했습니다.");
  expect(shown.some((text) => text.startsWith("오래된 정보 · 마지막 성공 "))).toBe(true);
  expect(nodes.filter(({ props }) => props.job?.id === "s")).toHaveLength(1);
});

it("switches the badge, totals, filter counts and open count to the selected profile's key", () => {
  const host = "switch-host";
  const profiles = [
    { handle: "first", bidScope: okScope, bids: [bidRow("a", "pending"), bidRow("b", "rejected", "lost")], openBids: 1 },
    { handle: "second", bidScope: { ...okScope, key: "locked" as const, result: null, lastSuccessAt: null }, bids: [], openBids: null },
  ];
  const before = texts(bidScreen(profiles, host));
  expect(before).toContain("합계 2 · 진행 중 1 · 낙찰 실패 1 · 대기 1");
  bidScreen(profiles, host).find(({ props }) => props.profile?.handle === "second")?.props.onSelect?.();
  const after = bidScreen(profiles, host);
  const shown = texts(after);
  expect(after.find(({ props }) => props.profile?.handle === "second")?.props.selected).toBe(true);
  expect(shown).toContain("합계 — · 진행 중 — · 낙찰 실패 — · 대기 —");
  expect(shown).toContain("연결 안 됨 — Bitwarden 금고가 잠겨 있습니다.");
  expect(shown).toContain("에이전트 입찰 · 명의 확인 필요");
  expect(after.filter(({ props }) => props.job && !props.job.assignmentId)).toHaveLength(0);
});

it("shows the verified handle on the badge and rows, and the needs-check reason after switching profiles", () => {
  const host = "binding-host";
  const verified: BidScope = { ...okScope, principal: "verified", handle: "alpha" };
  const profiles = [
    { handle: "alpha", bidScope: verified, bids: [{ ...bidRow("a", "pending"), principal: "agent-verified" as const }], openBids: 1 },
    { handle: "beta", bidScope: { ...okScope, principalReason: "handle-only" as const }, bids: [bidRow("b", "pending"), bidRow("c", "pending")], openBids: 2 },
  ];
  const before = bidScreen(profiles, host);
  expect(texts(before)).toContain("에이전트 입찰 · @alpha");
  expect(texts(before).some((text) => text.startsWith("명의 확인 필요 — "))).toBe(false);
  expect(before.find(({ props }) => props.job?.id === "a")?.props.principal).toBe("에이전트 · @alpha");
  before.find(({ props }) => props.profile?.handle === "beta")?.props.onSelect?.();
  const after = bidScreen(profiles, host);
  const shown = texts(after);
  expect(shown).toContain("에이전트 입찰 · 명의 확인 필요");
  expect(shown).toContain("명의 확인 필요 — 공개 프로필의 handle만 일치하고 에이전트 ID는 일치하지 않습니다.");
  expect(shown).toContain("합계 2 · 진행 중 2 · 낙찰 실패 0 · 대기 2");
  expect(shown).not.toContain("에이전트 입찰 · @alpha");
  expect(after.find(({ props }) => props.job?.id === "b")?.props.principal).toBe("에이전트 · 명의 확인 필요");
});
