import { isValidElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { readDashboard, type Dashboard, type JobStatus } from "../shared/contracts";
import { MarketScreen, pageRows } from "./screen";

const mocks = vi.hoisted(() => ({ data: undefined as Dashboard | undefined, read: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()] }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: (contract: unknown) => contract === readDashboard ? mocks.read : vi.fn() }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: mocks.data, refetch: vi.fn() }) }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({ Icon: "Icon" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));

type Props = { job?: JobStatus; children?: unknown; title?: string; session?: () => void; market?: () => void; disabled?: boolean; compact?: boolean; onSelect?: () => void; onPress?: () => void; selected?: boolean; primary?: boolean; profile?: { handle: string } };
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function screen(compact: boolean, navigation?: PluginSurfaceProps["navigation"], hostId = "host", multiple = false, count = 2, grouped = false) {
  const job: JobStatus = {
    id: "job", jobId: "job", assignmentId: "assignment", title: "작업", amount: null, bid: null, result: "assigned", state: "in_progress",
    group: "progress", round: 1, changes: 0, testRun: true, autoAcceptAt: null, agentId: "agent-1", workspaceId: "ws_1",
    canRework: false, history: [],
  };
  mocks.data = { profiles: [{
    handle: "illuwa-soft", category: "", phase: "polling", lastPollAt: null, nextPollAt: null, querying: false,
    connection: "connected", bids: Array.from({ length: count }, (_, n) => ({ ...job, id: `bid-${n}`, assignmentId: null, state: n === count - 1 ? "rejected" : "pending", result: n === count - 1 ? "lost" : null })), openBids: count - 1, workspaceId: "ws_1", jobs: Array.from({ length: count }, (_, n) => ({ ...job, id: `assignment-${n}`, group: grouped ? (["action", "progress", "finished"] as const)[n % 3]! : job.group, agentId: n === 0 ? job.agentId : null })),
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
