import { isValidElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { HUB_ORIGIN, type TriggerRow, type TriggersResult, type TriggerView } from "../shared/contracts";
import { driftLabel, fieldText, orderRows, triggerCounts, visibleFields } from "./trigger-model";
import { TriggersPanel } from "./triggers";

const mocks = vi.hoisted(() => ({ data: undefined as TriggersResult | undefined, error: null as unknown, expanded: false }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => vi.fn() }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: mocks.data, error: mocks.error, isFetching: false, refetch: vi.fn() }),
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: () => [mocks.expanded, vi.fn()],
}));

const RAN_AT = "2026-12-07T03:04:05.000Z";

const view = (over: Partial<TriggerView> = {}): TriggerView => ({
  enabled: false,
  on: ["github.pull_request"],
  filters: ["github.pull_request.connection: example"],
  agent: "claude · m1 · auto · -",
  repos: ["example/one"],
  headings: ["[One]"],
  ...over,
});

const ROWS: TriggerRow[] = [
  { name: "same", repo: view(), hub: view(), drift: [], only: null, refs: [] },
  {
    name: "running",
    repo: view({ enabled: true, agent: "claude · m1 · auto · -" }),
    hub: view({ enabled: true, agent: "codex · m2 · full-access · medium" }),
    drift: ["agent"],
    only: null,
    refs: [
      { path: "~/.factory/contract.md", exists: true },
      { path: "~/missing/file", exists: false },
    ],
  },
  { name: "flipped", repo: view({ enabled: true }), hub: view({ enabled: false }), drift: ["enabled"], only: null, refs: [] },
  { name: "repo-only", repo: view({ enabled: true }), hub: null, drift: [], only: "repo", refs: [] },
];

const OK: TriggersResult = {
  ranAt: RAN_AT,
  repo: { status: "ok", source: "illuwa-soft/paseo-hub@main (0123456)", count: 3 },
  hub: { status: "ok", source: "https://paseo-hub.illuwa.click", count: 3 },
  compared: true,
  triggers: ROWS,
};

type Props = { children?: unknown; accessibilityLabel?: string };
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function render(result: TriggersResult | undefined, { compact = false, expanded = false, error = null as unknown } = {}) {
  mocks.data = result;
  mocks.error = error;
  mocks.expanded = expanded;
  const tree = elements(TriggersPanel({ theme: { colors: {} } as PluginScreenProps["theme"], compact }));
  const texts = tree.filter((element) => element.type === "Text").map((element) => [element.props.children].flat().join(""));
  const labels = tree.flatMap((element) => (element.props.accessibilityLabel ? [element.props.accessibilityLabel] : []));
  return { texts, labels };
}

describe("triggers panel", () => {
  it("shows the counts, both sources and the run time", () => {
    const { texts } = render(OK);
    expect(texts).toEqual(expect.arrayContaining(["전체 4", "drift 3", "저장소 켜짐 3", "운영 켜짐 1", "없는 참조 1"]));
    expect(texts).toContain("저장소: illuwa-soft/paseo-hub@main (0123456) · 3개");
    expect(texts).toContain("운영: https://paseo-hub.illuwa.click · 3개");
    expect(texts.some((text) => text.startsWith("실행 시각 2026-12-07 "))).toBe(true);
  });

  it("lists drifting triggers first, each with its badge, and enabled for both sides on every card", () => {
    const { texts, labels } = render(OK);
    expect(labels.filter((label) => !label.startsWith("~"))).toEqual([
      "flipped, drift: enabled",
      "repo-only, drift: 저장소에만 있음",
      "running, drift: agent",
      "same, 일치",
    ]);
    const enabledRows = texts.flatMap((text, index) => (text === "enabled" || text === "enabled ≠" ? [texts.slice(index, index + 3)] : []));
    expect(enabledRows).toEqual([
      ["enabled ≠", "켜짐", "꺼짐"],
      ["enabled", "켜짐", "-"],
      ["enabled", "켜짐", "켜짐"],
      ["enabled", "꺼짐", "꺼짐"],
    ]);
    const agent = texts.indexOf("agent ≠");
    expect(texts.slice(agent, agent + 3)).toEqual(["agent ≠", "claude · m1 · auto · -", "codex · m2 · full-access · medium"]);
  });

  it("shows both sides' enabled for all fifteen triggers of the real shape, and taskmarket-decision's enabled drift", () => {
    const names = [
      "cf-paseo-hub-ledger-pr-owner", "code-review", "implement", "paseo-host-issue-owner", "paseo-host-pr-owner",
      "paseo-host-review-pr-a", "paseo-host-review-pr-b", "paseo-host-review-pr-c", "paseo-hub-issue-owner",
      "paseo-hub-pr-owner", "paseo-hub-review-pr-a", "paseo-hub-review-pr-b", "paseo-hub-review-pr-c", "smoke-hub",
      "taskmarket-decision",
    ];
    const repoOn = new Set(["code-review", "taskmarket-decision"]);
    const rows: TriggerRow[] = names.map((name) => {
      const repoEnabled = repoOn.has(name);
      const hubEnabled = name === "code-review";
      const drift: TriggerRow["drift"] = name === "smoke-hub" ? [] : repoEnabled === hubEnabled ? ["agent"] : ["enabled", "agent"];
      return { name, repo: view({ enabled: repoEnabled }), hub: view({ enabled: hubEnabled }), drift, only: null, refs: [] };
    });
    const { texts, labels } = render({
      ...OK,
      repo: { status: "ok", source: "illuwa-soft/paseo-hub@main (0123456)", count: 15 },
      hub: { status: "ok", source: HUB_ORIGIN, count: 15 },
      triggers: rows,
    });
    expect(texts).toEqual(expect.arrayContaining(["전체 15", "drift 14", "저장소 켜짐 2", "운영 켜짐 1"]));
    expect(labels).toHaveLength(15);
    expect(labels.slice(-2)).toEqual(["taskmarket-decision, drift: enabled, agent", "smoke-hub, 일치"]);
    const enabledRows = texts.flatMap((text, index) => (text.startsWith("enabled") ? [texts.slice(index, index + 3)] : []));
    expect(enabledRows).toHaveLength(15);
    expect(enabledRows[13]).toEqual(["enabled ≠", "켜짐", "꺼짐"]);
    expect(enabledRows.filter(([label]) => label === "enabled ≠")).toHaveLength(1);
    expect(enabledRows[labels.indexOf("code-review, drift: agent")]).toEqual(["enabled", "켜짐", "켜짐"]);
  });

  it("shows whether each ~/ reference of a running trigger exists", () => {
    const { labels, texts } = render(OK);
    expect(labels.filter((label) => label.startsWith("~"))).toEqual(["~/.factory/contract.md, 있음", "~/missing/file, 없음"]);
    expect(texts).toContain("~/ 참조 2개 (운영에서 켜진 프롬프트)");
  });

  it("shows every field when expanded, and labels the columns inline when compact", () => {
    const expanded = render(OK, { expanded: true }).texts;
    expect(expanded.filter((text) => text === "프롬프트 개요")).toHaveLength(4);
    const compact = render(OK, { compact: true }).texts;
    expect(compact).not.toContain("저장소");
    expect(compact).toContain("저장소 켜짐");
    expect(compact).toContain("운영 꺼짐");
  });

  it("keeps the side it read and says drift was not judged when the other failed", () => {
    const { texts, labels } = render({
      ...OK,
      hub: { status: "error", source: "https://paseo-hub.illuwa.click", kind: "exit", message: "paseo hub export exit 1\nError: not logged in" },
      compared: false,
      triggers: ROWS.map((row) => ({ ...row, hub: null, drift: [], only: null, refs: [] })),
    });
    expect(texts).toContain("운영: 명령이 실패했습니다");
    expect(texts).toContain("paseo hub export exit 1\nError: not logged in");
    expect(texts).toContain("한쪽을 읽지 못해 drift를 판정하지 않았습니다.");
    expect(texts).toContain("drift -");
    expect(labels.every((label) => label.endsWith("비교 안 함"))).toBe(true);
  });

  it("shows a failed RPC and a pending load", () => {
    expect(render(undefined, { error: new Error("socket closed") }).texts).toContain("RPC 오류: Error: socket closed");
    expect(render(undefined).texts).toContain("불러오는 중…");
  });
});

describe("trigger model", () => {
  it("prints each field of a side, and a missing side as -", () => {
    const v = view({ filters: ["a: 1", "b: 2"], on: ["x", "y"], repos: [] });
    expect(fieldText(v, "filters")).toBe("a: 1\nb: 2");
    expect(fieldText(v, "on")).toBe("x, y");
    expect(fieldText(v, "repos")).toBe("(없음)");
    expect(fieldText(view({ enabled: null }), "enabled")).toBe("-");
    expect(fieldText(null, "agent")).toBe("-");
  });

  it("names the drift, the missing side, or agreement", () => {
    expect(driftLabel({ ...ROWS[0]!, only: "hub", hub: view(), repo: null }, true)).toBe("drift: 운영에만 있음");
    expect(driftLabel({ ...ROWS[0]!, drift: ["enabled", "headings"] }, true)).toBe("drift: enabled, 프롬프트 개요");
  });

  it("keeps enabled and the drifting fields in contract order", () => {
    expect(visibleFields({ ...ROWS[0]!, drift: ["headings", "on"] }, false)).toEqual(["enabled", "on", "headings"]);
  });

  it("orders by drift then name and counts enabled per side", () => {
    expect(orderRows(ROWS).map((row) => row.name)).toEqual(["flipped", "repo-only", "running", "same"]);
    expect(triggerCounts(ROWS)).toEqual({ total: 4, drift: 3, repoEnabled: 3, hubEnabled: 1, missingRefs: 1 });
  });
});
