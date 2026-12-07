import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * recommendation-v1 policy values (#65, #69). Changing any value means a new policy version, so a
 * stored run is always evaluated against the numbers it names.
 */
export const RECOMMENDATION_POLICY = {
  version: "recommendation-v1",
  /** The gate table the engine applies; bumps when a gate's rule changes. */
  gateTableVersion: "recommendation-v1.gates.1",
  refreshMs: 15 * 60_000,
  /** Net payout multiplier after the 5% market fee, as a decimal string. */
  feeMultiplier: "0.95",
  /** n = 0..competitionLowMax valid competing bids counts as low competition. */
  competitionLowMax: 2,
  boardPageSize: 100,
  /** Board pages read at most per run; reaching it without an empty page makes the run partial. */
  maxBoardPages: 50,
  /** Stored runs kept per profile; the oldest are removed past this. */
  maxStoredRuns: 96,
  /** Runs older than this are removed, except the newest one, which stays on show (#69: 30 days). */
  maxRunAgeMs: 30 * 24 * 60 * 60_000,
  /** The cost table a run is evaluated with; operator cost inputs arrive in a later ticket. */
  costTableVersion: "recommendation-v1.costs.1",
  /** The only budget token a candidate can pass on. */
  passCurrency: "USDC",
} as const;

export type RecommendationPolicy = typeof RECOMMENDATION_POLICY;

/** The board query every run uses: no q, every kind, sort by budget, full pages. */
export function boardPagePath(offset: number): string {
  return `jobs/board?sort=budget&limit=${RECOMMENDATION_POLICY.boardPageSize}&offset=${offset}`;
}

export const gateIds = ["paid_work", "currency", "eligibility", "schedule_capacity", "delivery_terms", "economics"] as const;
export type GateId = typeof gateIds[number];
export const gateStatuses = ["pass", "hold", "exclude"] as const;
export type GateStatus = typeof gateStatuses[number];

const gateResult = z.object({
  id: z.enum(gateIds),
  status: z.enum(gateStatuses),
  /** "structured" for a board field, "judgment:<source>" for a stored judgment, "policy" for a policy rule. */
  source: z.string(),
  reason: z.string(),
  /** The evidence that would move a hold forward; empty on pass and exclude. */
  next: z.array(z.string()),
});
export type GateResult = z.infer<typeof gateResult>;

const missingField = z.object({ field: z.string(), reason: z.string() });
export const visibilities = ["public", "private", "quote"] as const;
export type Visibility = typeof visibilities[number];

const candidate = z.object({
  jobId: z.string(),
  title: z.string().nullable(),
  visibility: z.enum(visibilities),
  jobKind: z.string().nullable(),
  jobStatus: z.string().nullable(),
  budgetAmount: z.string().nullable(),
  budgetToken: z.string().nullable(),
  outcome: z.enum(gateStatuses),
  lane: z.string().nullable(),
  gateResults: z.array(gateResult),
  missing: z.array(missingField),
  // Economics fields stay null until operator inputs exist (#73); a budget is never copied into A.
  amountSource: z.string().nullable(),
  A: z.string().nullable(),
  costLow: z.string().nullable(),
  costBase: z.string().nullable(),
  costHigh: z.string().nullable(),
  netLow: z.string().nullable(),
  netBase: z.string().nullable(),
  netHigh: z.string().nullable(),
  competition: z.enum(["low", "high", "unknown"]),
  buyerHistory: z.enum(["positive", "unknown"]),
  followup: z.enum(["strong", "weak", "none", "unknown"]),
  capacityScenario: z.string().nullable(),
  decisionRecord: z.array(z.string()),
  sortKey: z.array(z.string()).nullable(),
  rank: z.number().int().nullable(),
  overlappingRangeWarning: z.boolean(),
});
export type Candidate = z.infer<typeof candidate>;

const pageMeta = z.object({
  url: z.string(),
  query: z.record(z.string(), z.string()),
  offset: z.number().int(),
  status: z.number().int().nullable(),
  sha256: z.string().nullable(),
  marketError: z.object({ code: z.string().nullable(), requestId: z.string().nullable() }).nullable(),
  jobs: z.number().int().nullable(),
  error: z.string().nullable(),
  fetchedAt: z.string(),
});
export type PageMeta = z.infer<typeof pageMeta>;

export const partialReasons = ["repeated_page", "http_error", "network_error", "parse_error", "page_limit"] as const;
export type PartialReason = typeof partialReasons[number];

const runMeta = z.object({
  runId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  caller: z.string(),
  complete: z.boolean(),
  partialReasons: z.array(z.enum(partialReasons)),
  contentHash: z.string(),
  policyVersion: z.string(),
  gateTableVersion: z.string(),
  costTableVersion: z.string(),
  criteria: z.object({ revision: z.string(), sha256: z.string() }).nullable(),
  pages: z.array(pageMeta),
  jobs: z.number().int(),
});
export type RunMeta = z.infer<typeof runMeta>;

const evaluation = z.object({
  policyVersion: z.string(),
  gateTableVersion: z.string(),
  criteria: z.object({ revision: z.string(), sha256: z.string() }).nullable(),
  inputHash: z.string(),
  outputHash: z.string(),
  evaluatedAt: z.string(),
  counts: z.object({ pass: z.number().int(), hold: z.number().int(), exclude: z.number().int() }),
  candidates: z.object({ public: z.array(candidate), private: z.array(candidate), quote: z.array(candidate) }),
});
export type Evaluation = z.infer<typeof evaluation>;

const profileRecommendations = z.object({
  handle: z.string(),
  refreshing: z.boolean(),
  lastCheckedAt: z.string().nullable(),
  error: z.enum(["vault-locked", "collect-failed", "store-failed"]).nullable(),
  run: runMeta.nullable(),
  evaluation: evaluation.nullable(),
});
export type ProfileRecommendations = z.infer<typeof profileRecommendations>;
const recommendations = z.object({ profiles: z.array(profileRecommendations) });
export type Recommendations = z.infer<typeof recommendations>;

/** Read-only: returns stored runs and their evaluation; refresh only starts another board GET run. */
export const readRecommendations = defineRpc({
  name: "market.recommendations",
  input: z.object({ handle: z.string().optional(), refresh: z.boolean().optional() }),
  output: recommendations,
});
