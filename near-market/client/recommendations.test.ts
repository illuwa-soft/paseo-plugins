import { isValidElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { saveInputs } from "../shared/economics";
import { readRecommendations, type Candidate, type Recommendations as Data } from "../shared/recommendation";
import { readResearchBudget, saveResearchBudget, startResearch } from "../shared/research";
import { readResearchStatus, resumeResearch, type ResearchStatusOutput } from "../shared/research-status";
import { Recommendations } from "./recommendations";

const mocks = vi.hoisted(() => ({ data: undefined as Data | undefined, research: undefined as ResearchStatusOutput | undefined, states: [] as unknown[], contracts: [] as unknown[], read: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: (initial: unknown) => [mocks.states.length > 0 ? mocks.states.shift() : typeof initial === "function" ? (initial as () => unknown)() : initial, vi.fn()] }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: (contract: unknown) => { mocks.contracts.push(contract); return mocks.read; } }));
vi.mock("@tanstack/react-query", () => ({ useQuery: ({ queryKey }: { queryKey: string[] }) => ({ data: queryKey.includes("research-status") ? mocks.research : mocks.data, refetch: vi.fn() }) }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ SettingsAction: "SettingsAction", SettingsCard: "SettingsCard", SettingsInput: "SettingsInput", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch" }));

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
  // The expanded row has a failed research, so its detail offers the explicit resume.
  mocks.research = { status: "ok", policy: { wallClockMinutes: 120, checkpointMinutes: 60, extendable: false, maxResultBytes: 262_144 }, entries: [{
    claimKey: "c".repeat(64), jobId: "hold-1", bundleHash: "b".repeat(64), state: "failed", reason: "start_failed", attemptId: "a".repeat(32), attemptNumber: 1, agentId: null,
    startedAt: "2026-12-07T00:00:00.000Z", checkpointDueAt: "2026-12-07T01:00:00.000Z", deadlineAt: "2026-12-07T02:00:00.000Z", checkpoint: null,
    cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "0", remainingUSDC: "3", estimated: false },
    attempts: [{ attemptId: "a".repeat(32), number: 1, state: "failed", agentId: null, startedAt: "2026-12-07T00:00:00.000Z", reservedUSDC: "3", incurredUSDC: "0", estimated: false, minutesUsed: null }],
    result: null, rejection: null, canResume: true }] };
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
  // The list reaches the daemon through the read-only recommendations RPC, the inputs save, the research hand-off, its status read and the explicit resume; none calls the market.
  expect(new Set(mocks.contracts)).toEqual(new Set([readRecommendations, saveInputs, startResearch, readResearchBudget, saveResearchBudget, readResearchStatus, resumeResearch]));
  expect(pressables.filter((label) => label === "조사 재개")).toHaveLength(1);
  // A hold row offers research; the excluded row does not.
  expect(pressables.filter((label) => label === "조사 맡기기")).toHaveLength(1);
  // No action of the inputs editor bids either.
  const actions = tree.filter((element) => element.type === "SettingsAction").map((element) => String((element.props as { actionLabel?: string }).actionLabel));
  expect(actions).toContain("입력 저장");
  expect(actions.filter((label) => /입찰|제출|bid/i.test(label))).toEqual([]);
  expect(all).toContain("실수령 순위 없음: 제안 예정액(A) 없음, 공고 예산은 A로 쓰지 않음");
  expect(all).toContain("경쟁 미확인 · 구매 이력 미확인 · 후속 미확인");
});

it("shows the lane rank, net range rounded for display and the overlap warning of a ranked row", () => {
  const ranked = { ...row("pass-1", "pass", [gate("economics", "pass", "N_low 22.5 > 0")]), lane: "one_off", rank: 1, A: "50", amountSource: "proposed" as const,
    costLow: "15", costBase: "18", costHigh: "25", netLow: "22.5", netBase: "29.5", netHigh: "32.5", competition: "low" as const,
    overlappingRangeWarning: true, tieNote: "실수령·구매 이력 동률, 경쟁 낮음 우선(높음·미확인은 가점 없음)" };
  mocks.data = { profiles: [{ handle: "illuwa-soft", refreshing: false, lastCheckedAt: null, error: null, run: null,
    evaluation: { policyVersion: "recommendation-v1", gateTableVersion: "g", criteria: null, inputHash: "i", outputHash: "o".repeat(12), evaluatedAt: "t", inputsRevision: 3,
      counts: { pass: 1, hold: 0, exclude: 0 }, candidates: { public: [ranked], private: [], quote: [] } },
    inputs: { revision: 3, savedAt: "t", jobs: {}, myself: null } }] };
  mocks.states = ["pass-1", ["public:pass"], null];
  const tree = elements(Recommendations({ handle: "illuwa-soft", hostId: "host", colors: {} as PluginSurfaceProps["theme"]["colors"] }));
  const all = text(tree.filter((element) => element.type === "Text"));
  expect(all).toContain("일회성 1위");
  expect(all).toContain("확실한 우열 아님");
  expect(all).toContain("실수령 N 22.50 USDC ~ 32.50 USDC (base 29.50 USDC) · 선정·검수 통과 조건부 추정");
  expect(all).toContain("순위 근거: 실수령·구매 이력 동률, 경쟁 낮음 우선");
  expect(all).toContain("Myself 약정 전체 입력 확인 없음(용량 보류) · 입력 revision 3");
});
