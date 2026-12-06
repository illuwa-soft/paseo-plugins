import { isValidElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { readDashboard, type Dashboard, type JobStatus } from "../shared/contracts";
import { MarketScreen } from "./screen";

const mocks = vi.hoisted(() => ({ data: undefined as Dashboard | undefined, read: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()] }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: (contract: unknown) => contract === readDashboard ? mocks.read : vi.fn() }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: mocks.data, refetch: vi.fn() }) }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));

type Props = { children?: unknown; title?: string; session?: () => void; market?: () => void; disabled?: boolean; compact?: boolean; onSelect?: () => void; onPress?: () => void; selected?: boolean; primary?: boolean; profile?: { handle: string } };
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function screen(compact: boolean, navigation?: PluginSurfaceProps["navigation"], hostId = "host", multiple = false) {
  const job: JobStatus = {
    id: "job", jobId: "job", assignmentId: "assignment", title: "작업", amount: null, bid: null, result: "assigned", state: "in_progress",
    group: "progress", round: 1, changes: 0, testRun: true, autoAcceptAt: null, agentId: "agent-1", workspaceId: "ws_1",
    canRework: false, history: [],
  };
  mocks.data = { profiles: [{
    handle: "illuwa-soft", category: "", phase: "polling", lastPollAt: null, nextPollAt: null, querying: false,
    connection: "connected", openBids: 0, workspaceId: "ws_1", jobs: [job, { ...job, id: "second", agentId: null }],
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
  const rows = screen(false, { openAgent, openWorkspace: vi.fn() }).filter(({ props }) => "session" in props);
  expect(rows).toHaveLength(2);
  rows[0]?.props.session?.();
  expect(openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-1", serverId: "host" });
  expect(rows[1]?.props.session).toBeUndefined();
});
it("exposes the Market browser action only when the SDK supports it", () => {
  expect(screen(false).some(({ props }) => props.market)).toBe(false);
  const openBrowser = vi.fn();
  const row = screen(true, { openAgent: vi.fn(), openWorkspace: vi.fn(), openBrowser }).find(({ props }) => props.market);
  expect(row?.props.compact).toBe(true);
  row?.props.market?.();
  expect(openBrowser).toHaveBeenCalledWith({ workspaceId: "ws_1", serverId: "host", url: "https://market.near.ai/hiring/jobs/job" });
});

it("restores profile and filter after a screen remount, separately for each host", () => {
  const host = "selection-host";
  screen(false, undefined, host, true).find(({ props }) => props.profile?.handle === "second-profile")?.props.onSelect?.();
  const returned = screen(false, undefined, host, true);
  expect(returned.find(({ props }) => props.profile?.handle === "second-profile")?.props.selected).toBe(true);
  returned.find(({ props }) => props.title === "진행 중")?.props.onPress?.();
  const filtered = screen(false, undefined, host, true);
  expect(filtered.find(({ props }) => props.title === "진행 중")?.props.primary).toBe(true);
  expect(filtered.find(({ props }) => props.profile?.handle === "second-profile")?.props.selected).toBe(true);
  const otherHost = screen(false, undefined, "other-host", true);
  expect(otherHost.find(({ props }) => props.title === "전체")?.props.primary).toBe(true);
  expect(otherHost.find(({ props }) => props.profile?.handle === "illuwa-soft")?.props.selected).toBe(true);
});
