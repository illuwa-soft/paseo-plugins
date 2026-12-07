import { isValidElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { readRecommendations, type Candidate, type Recommendations as Data } from "../shared/recommendation";
import { Recommendations } from "./recommendations";

const mocks = vi.hoisted(() => ({ data: undefined as Data | undefined, states: [] as unknown[], contracts: [] as unknown[], read: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: () => [mocks.states.shift(), vi.fn()] }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: (contract: unknown) => { mocks.contracts.push(contract); return mocks.read; } }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: mocks.data, refetch: vi.fn() }) }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));

type Props = { children?: unknown; onPress?: () => void; accessibilityRole?: string };
/** Renders function components shallowly so every host element of the tree is visible. */
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  if (typeof node.type === "function") return elements((node.type as (props: unknown) => unknown)(node.props));
  return [node, ...elements(node.props.children)];
}
function text(node: unknown): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}

const gate = (id: Candidate["gateResults"][number]["id"], status: "pass" | "hold" | "exclude", reason: string) => ({ id, status, source: "structured", reason, next: [] });
const row = (jobId: string, outcome: Candidate["outcome"], gates: Candidate["gateResults"]): Candidate => ({
  jobId, title: `잡 ${jobId}`, visibility: "public", jobKind: "standard", jobStatus: "open", budgetAmount: "50", budgetToken: "USDC", outcome, lane: null,
  gateResults: gates, missing: [], amountSource: null, A: null, costLow: null, costBase: null, costHigh: null, netLow: null, netBase: null, netHigh: null,
  competition: "unknown", buyerHistory: "unknown", followup: "unknown", capacityScenario: null, decisionRecord: [], sortKey: null, rank: null, overlappingRangeWarning: false,
});

it("shows run metadata, partial state and gate reasons, with no bid action anywhere", () => {
  mocks.data = { profiles: [{
    handle: "illuwa-soft", refreshing: false, lastCheckedAt: "2026-12-07T00:00:05.000Z", error: null,
    run: { runId: "12345678-aaaa-4aaa-8aaa-aaaaaaaaaaaa", startedAt: "2026-12-07T00:00:00.000Z", finishedAt: "2026-12-07T00:00:05.000Z", caller: "agent-token",
      complete: false, partialReasons: ["repeated_page"], contentHash: "a".repeat(64), policyVersion: "recommendation-v1", gateTableVersion: "recommendation-v1.gates.1",
      costTableVersion: "recommendation-v1.costs.1", criteria: null,
      pages: [{ url: "u", query: {}, offset: 0, status: 200, sha256: "x", marketError: null, jobs: 2, error: null, fetchedAt: "t" }], jobs: 2 },
    evaluation: { policyVersion: "recommendation-v1", gateTableVersion: "recommendation-v1.gates.1", criteria: null, inputHash: "i", outputHash: "b".repeat(64), evaluatedAt: "t",
      counts: { pass: 0, hold: 1, exclude: 1 },
      candidates: { public: [
        row("hold-1", "hold", [gate("economics", "hold", "제안 예정액(A) 필요: 공고 예산(50 USDC)은 A로 쓰지 않음")]),
        row("exclude-1", "exclude", [gate("currency", "exclude", "USDC가 아닌 통화(USD): 순수령 계산으로 우회 불가")]),
      ], private: [], quote: [] } },
  }] };
  // useState order in the component: expanded row, opened sections, message.
  mocks.states = ["hold-1", ["public:pass", "public:hold", "public:exclude"], null];
  const tree = elements(Recommendations({ handle: "illuwa-soft", hostId: "host", colors: {} as PluginSurfaceProps["theme"]["colors"] }));
  const all = text(tree.filter((element) => element.type === "Text"));
  expect(all).toContain("부분 수집 · 반복 페이지");
  expect(all).toContain("원문 hash aaaaaaaaaaaa · 정책 recommendation-v1 · 판정표 recommendation-v1.gates.1");
  expect(all).toContain("공개 표준 후보 · 보류 1");
  expect(all).toContain("제안 예정액(A) 필요: 공고 예산(50 USDC)은 A로 쓰지 않음");
  expect(all).toContain("USDC가 아닌 통화(USD): 순수령 계산으로 우회 불가");
  expect(all).toContain("추천은 조사 우선순위이며 입찰 승인이 아닙니다");
  // Every pressable is a collection, section or row toggle; none bids.
  const pressables = tree.filter((element) => element.type === "Pressable").map((element) => text(element.props.children));
  expect(pressables.length).toBeGreaterThan(0);
  expect(pressables.filter((label) => /입찰|제출|bid/i.test(label))).toEqual([]);
  // The list reaches the daemon through the read-only recommendations RPC only.
  expect(new Set(mocks.contracts)).toEqual(new Set([readRecommendations]));
});
