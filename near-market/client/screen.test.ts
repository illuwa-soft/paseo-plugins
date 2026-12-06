import { isValidElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { configSchema, type Status } from "../shared/contracts";
import { MarketScreen } from "./screen";

const mocks = vi.hoisted(() => ({ useSettings: vi.fn(), useMarketStatus: vi.fn() }));
vi.mock("@getpaseo/plugin/client", () => ({ useSettings: mocks.useSettings }));
vi.mock("./status", async (importOriginal) => ({
  ...await importOriginal<typeof import("./status")>(),
  useMarketStatus: mocks.useMarketStatus,
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: "ScrollView", SettingsAction: "SettingsAction", SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput", SettingsSection: "SettingsSection", SettingsSwitch: "SettingsSwitch",
}));

type ElementProps = {
  children?: unknown;
  accessibilityRole?: string;
  onPress?: () => void;
  url?: string | null;
  style?: { flexDirection?: string };
};

function elements(node: unknown): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<ElementProps>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function screen(compact: boolean, navigation: PluginSurfaceProps["navigation"], statusError = false) {
  const status: Status = {
    phase: "polling", lastPollAt: 100, nextPollAt: 200,
    assignments: [
      { id: "assignment-1", agentId: "agent-1", phase: "active", attempts: 0, nextAttemptAt: 0 },
      { id: "assignment-2", agentId: null, phase: "uncertain", attempts: 1, nextAttemptAt: 0 },
      { id: "assignment-3", agentId: "agent-3", phase: "active", attempts: 0, nextAttemptAt: 0 },
    ],
  };
  mocks.useMarketStatus.mockReturnValue(statusError ? { isError: true } : { data: status, isError: false });
  mocks.useSettings.mockReturnValue({ status: "ready", values: configSchema.parse({ handle: "another-team" }), revision: "1" });
  return elements(MarketScreen({
    host: { id: "host", label: "Host" },
    theme: { colors: {} } as PluginSurfaceProps["theme"],
    layout: { compact, platform: "web" },
    ...(navigation && { navigation }),
  }));
}

it("opens each assigned row's own agent and provides no action for the unassigned row", () => {
  const openAgent = vi.fn();
  const buttons = screen(false, { openAgent, openWorkspace: vi.fn() })
    .filter(({ props }) => props.accessibilityRole === "button");
  expect(buttons).toHaveLength(2);
  buttons.forEach(({ props }) => props.onPress?.());
  expect(openAgent.mock.calls).toEqual([[{ agentId: "agent-1" }], [{ agentId: "agent-3" }]]);
  expect(screen(false, undefined).some(({ props }) => props.accessibilityRole === "button")).toBe(false);
});

it.each([[false, "row"], [true, "column"]] as const)("shows both channels and endpoint URLs with compact=%s", (compact, direction) => {
  const nodes = screen(compact, undefined);
  expect(nodes.some(({ props }) => props.style?.flexDirection === direction)).toBe(true);
  expect(nodes.flatMap(({ props }) => props.url ?? [])).toEqual([
    "https://paseo.illuwa.click/hooks/market.near.ai/another-team",
    "http://127.0.0.1:8787/hooks/market.near.ai/another-team",
    "https://market.near.ai/v1/agents/me/assignments?status=all&limit=100&offset=0",
  ]);
});

it("identifies unknown history when the first status read fails", () => {
  const values = screen(false, undefined, true).flatMap(({ props }) => props.children);
  expect(values.filter((value) => value === "미확인")).toHaveLength(4);
  expect(values).not.toContain("아직 없음");
});
