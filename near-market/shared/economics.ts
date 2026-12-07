import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { amountErrorText, checkAmount, compareDecimal } from "./decimal";

/** An entered USDC amount or quantity: plain decimal, at most six fractional digits, normalized. */
function decimalText(options: { allowZero: boolean }) {
  return z.string().transform((text, context) => {
    const checked = checkAmount(text, options);
    if (checked.ok) return checked.value;
    context.addIssue({ code: "custom", message: amountErrorText(checked.error) });
    return z.NEVER;
  });
}
export const positiveDecimal = decimalText({ allowZero: false });
export const nonNegativeDecimal = decimalText({ allowZero: true });

// ---------------------------------------------------------------------------------------------
// Settings document (written by the client): rates, the cost table and capacity limits.
// ---------------------------------------------------------------------------------------------

export const rateKinds = ["token", "container"] as const;
const rateEntry = z.object({
  id: z.string().trim().min(1),
  kind: z.enum(rateKinds),
  label: z.string().trim().default(""),
  /** What one quantity of this rate is, e.g. "1M input tokens" or "container hour". */
  unit: z.string().trim().default(""),
  /** USDC per unit. */
  price: nonNegativeDecimal,
});
export type RateEntry = z.infer<typeof rateEntry>;

export const economicsSchema = z.object({
  /** The common hourly rate in USDC, the same for every candidate. */
  hourlyRate: nonNegativeDecimal.nullable().default(null),
  /** The operator's name for this cost table; a run copies it with the values. */
  costTableVersion: z.string().trim().default(""),
  rates: z.array(rateEntry).default([]).refine((rates) => new Set(rates.map(({ id }) => id)).size === rates.length, "Duplicate rate id"),
  /** Hours available for post-award work within the selection window. */
  availableHours: nonNegativeDecimal.nullable().default(null),
  /** Container quantity (in the container rates' unit) available for post-award work. */
  containerLimit: nonNegativeDecimal.nullable().default(null),
});
export type Economics = z.infer<typeof economicsSchema>;
export const economicsSettings = defineSettings({ id: "economics", scope: "host", version: 1, schema: economicsSchema });

/** The settings values a run was collected with, and the hash the server computed over them. */
export const economicsSnapshot = z.object({
  hourlyRate: z.string().nullable(),
  costTableVersion: z.string(),
  rates: z.array(z.object({ id: z.string(), kind: z.enum(rateKinds), label: z.string(), unit: z.string(), price: z.string() })),
  availableHours: z.string().nullable(),
  containerLimit: z.string().nullable(),
  sha256: z.string(),
});
export type EconomicsSnapshot = z.infer<typeof economicsSnapshot>;

// ---------------------------------------------------------------------------------------------
// Operator inputs (written by the daemon under plugin-data through market.inputs.save).
// ---------------------------------------------------------------------------------------------

/**
 * "schedule" is the schedule half of schedule_capacity that fields cannot carry: the body's delivery
 * deadline (SLA) as distinct from the entry deadline, or, without a fixed one, the proposed delivery
 * period and the selection window (#65). On a pending bid's job it also says that bid's selection
 * timing and SLA are known.
 */
export const judgmentGates = ["paid_work", "eligibility", "delivery_terms", "schedule", "lane", "followup"] as const;
export const judgmentSources = ["router", "direct", "manual"] as const;
/** A stored meaning judgment (#69). The plugin never asks a model; judgments arrive as inputs. */
export const semanticJudgment = z.object({
  /** A gate the engine cannot read from fields, "lane" (one_off | operated) or "followup" (strong | weak | none). */
  gateId: z.enum(judgmentGates),
  choice: z.string().min(1),
  source: z.enum(judgmentSources),
  confidence: z.number().min(0).max(1).nullable(),
  reason: z.string(),
  evidenceHash: z.string(),
  at: z.string(),
});
export type SemanticJudgment = z.infer<typeof semanticJudgment>;

export const costKinds = ["token", "container", "time", "other"] as const;
export type CostKind = typeof costKinds[number];
export const costPhases = ["pre_award", "post_award"] as const;
export type CostPhase = typeof costPhases[number];

/**
 * One cost estimate line. Token and container lines are quantities of a rate in the cost table,
 * time lines are hours at the common hourly rate, other lines are USDC. A null quantity is an
 * unknown cost: it holds economics instead of counting as zero.
 */
const costLine = z.object({
  id: z.string().trim().min(1),
  kind: z.enum(costKinds),
  phase: z.enum(costPhases),
  rateId: z.string().trim().min(1).nullable().default(null),
  label: z.string().trim().default(""),
  low: nonNegativeDecimal.nullable(),
  base: nonNegativeDecimal.nullable(),
  high: nonNegativeDecimal.nullable(),
}).superRefine((line, context) => {
  if ((line.kind === "token" || line.kind === "container") && line.rateId === null) context.addIssue({ code: "custom", message: "단가표 항목(rateId)이 필요합니다", path: ["rateId"] });
  const { low, base, high } = line;
  if (low !== null && base !== null && compareDecimal(low, base) > 0) context.addIssue({ code: "custom", message: "low는 base 이하여야 합니다", path: ["low"] });
  if (base !== null && high !== null && compareDecimal(base, high) > 0) context.addIssue({ code: "custom", message: "base는 high 이하여야 합니다", path: ["high"] });
  if (low !== null && high !== null && compareDecimal(low, high) > 0) context.addIssue({ code: "custom", message: "low는 high 이하여야 합니다", path: ["high"] });
});
export type CostLine = z.infer<typeof costLine>;

export const amountSources = ["proposed", "existing_bid"] as const;

/** Observed valid competing bids; without it competition stays unknown. */
const competitionEvidence = z.object({ count: z.number().int().min(0), observedAt: z.string().min(1), source: z.string().trim().min(1) });
/** Buyer-side history; positive only when all three counts are known (#65). */
const buyerEvidence = z.object({
  completed: z.number().int().min(0).nullable(),
  paid: z.number().int().min(0).nullable(),
  openDisputes: z.number().int().min(0).nullable(),
  source: z.string().trim().min(1),
  checkedAt: z.string().min(1),
});

const jobInputsFields = {
  /** The proposed or existing bid amount A in USDC. Never the job's budget. */
  amount: positiveDecimal.nullable(),
  amountSource: z.enum(amountSources).nullable(),
  amountNote: z.string().default(""),
  costs: z.array(costLine).default([]).refine((lines) => new Set(lines.map(({ id }) => id)).size === lines.length, "Duplicate cost line id"),
  competition: competitionEvidence.nullable().default(null),
  buyerHistory: buyerEvidence.nullable().default(null),
  judgments: z.array(semanticJudgment).default([]),
};
/** What the client sends for one job; the server stamps the time it stored it. */
export const jobInputsEdit = z.object(jobInputsFields).superRefine((value, context) => {
  if (value.amount !== null && value.amountSource === null) context.addIssue({ code: "custom", message: "금액 출처가 필요합니다", path: ["amountSource"] });
});
export type JobInputsEdit = z.infer<typeof jobInputsEdit>;
export const jobInputs = z.object({ ...jobInputsFields, updatedAt: z.string() });
export type JobInputs = z.infer<typeof jobInputs>;

/** A Myself (person-named) in-progress commitment the agent key cannot read, entered by hand. */
const commitment = z.object({
  id: z.string().trim().min(1),
  label: z.string().trim().default(""),
  /** Remaining hours this commitment needs within the selection window. */
  hours: nonNegativeDecimal,
  containerUnits: nonNegativeDecimal.nullable().default(null),
});
export type Commitment = z.infer<typeof commitment>;
export const myselfEdit = z.object({
  commitments: z.array(commitment).default([]),
  /** The operator confirms the Myself list is complete. */
  complete: z.boolean(),
});
export type MyselfEdit = z.infer<typeof myselfEdit>;
export const myselfInputs = myselfEdit.extend({ confirmedAt: z.string().nullable(), updatedAt: z.string() });
export type MyselfInputs = z.infer<typeof myselfInputs>;

/** One stored revision of a profile's operator inputs. Every save writes a new one; none is removed. */
export const operatorInputs = z.object({
  revision: z.number().int().min(1),
  savedAt: z.string(),
  jobs: z.record(z.string(), jobInputs),
  myself: myselfInputs.nullable(),
});
export type OperatorInputsDocument = z.infer<typeof operatorInputs>;

/** Saves one job's inputs and/or the Myself list as a new revision, if `baseRevision` is still the latest. */
export const saveInputs = defineRpc({
  name: "market.inputs.save",
  input: z.object({
    handle: z.string(),
    /** The revision the edit started from; 0 when there is none yet. */
    baseRevision: z.number().int().min(0),
    job: z.object({ jobId: z.string().min(1), inputs: jobInputsEdit }).optional(),
    myself: myselfEdit.optional(),
  }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("saved"), revision: z.number().int(), savedAt: z.string() }),
    z.object({ status: z.literal("conflict"), revision: z.number().int() }),
    z.object({ status: z.literal("unknown-profile") }),
  ]),
});
