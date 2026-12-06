import { isValidElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { readDashboard, type Dashboard, type JobStatus } from "../shared/contracts";
import { MarketScreen } from "./screen";

const mocks = vi.hoisted(() => ({ data: undefined as Dashboard | undefined, read: vi.fn(), openChatOnWeb: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: (initial: unknown) => [initial, vi.fn()] }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: (contract: unknown) => contract === readDashboard ? mocks.read : vi.fn() }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: mocks.data, refetch: vi.fn() }) }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));
vi.mock("./web", () => ({ openChatOnWeb: mocks.openChatOnWeb }));

type Props = { children?: unknown; title?: string; session?: () => void; market?: () => void; disabled?: boolean; compact?: boolean };
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function screen(compact: boolean, navigation?: PluginSurfaceProps["navigation"]) {
  const job: JobStatus = {
    id: "job", jobId: "job", assignmentId: "assignment", title: "작업", amount: null, bid: null, result: "assigned", state: "in_progress",
    group: "progress", round: 1, changes: 0, testRun: true, autoAcceptAt: null, agentId: "agent-1", workspaceId: "ws_1",
    canRework: false, history: [],
  };
  mocks.data = { profiles: [{
    handle: "illuwa-soft", category: "", phase: "polling", lastPollAt: null, nextPollAt: null, querying: false,
    connection: "connected", openBids: 0, workspaceId: "ws_1", jobs: [job, { ...job, id: "second", agentId: null }],
  }] };
  return elements(MarketScreen({
    host: { id: "host", label: "Host" },
    theme: { colors: {} } as PluginSurfaceProps["theme"],
    layout: { compact, platform: "web" },
    ...(navigation && { navigation }),
  }));
}
it("opens the assignment workspace chat for the correct agent", () => {
  const openAgent = vi.fn();
  mocks.openChatOnWeb.mockReturnValue(true);
  const rows = screen(false, { openAgent, openWorkspace: vi.fn() }).filter(({ props }) => "session" in props);
  expect(rows).toHaveLength(2);
  rows[0]?.props.session?.();
  expect(mocks.openChatOnWeb).toHaveBeenCalledWith("host", "ws_1", "agent-1");
  expect(openAgent).not.toHaveBeenCalled();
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
