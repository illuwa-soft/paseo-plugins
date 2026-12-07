import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** The one plan format this plugin reads; paseo-host's `install_plan.py --json` prints it. */
export const PLAN_SCHEMA = "install-plan/v1";

export const STATUSES = ["drift", "missing", "not-link", "ok"] as const;
export const statusSchema = z.enum(STATUSES);
export type EntryStatus = z.infer<typeof statusSchema>;

/**
 * One installed path as the installer sees it. zod objects drop keys they do not declare, so a
 * field a newer plan adds never reaches the RPC response.
 */
export const entrySchema = z.object({
  path: z.string(),
  owner: z.string(),
  kind: z.enum(["link", "text", "release-link"]),
  expected: z.string().nullable(),
  actual: z.string().nullable(),
  status: statusSchema,
});
export type PlanEntry = z.infer<typeof entrySchema>;

export const planSchema = z.object({
  schema: z.literal(PLAN_SCHEMA),
  source: z.object({ checkout: z.string(), head: z.string() }),
  entries: z.array(entrySchema),
});
export type InstallPlan = z.infer<typeof planSchema>;

/** Why a plan could not be shown: the script did not run, exited non-zero, or printed the wrong thing. */
export const failureKindSchema = z.enum(["spawn", "exit", "json", "schema"]);
export type FailureKind = z.infer<typeof failureKindSchema>;

export const planResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), ranAt: z.string(), plan: planSchema }),
  z.object({ status: z.literal("error"), ranAt: z.string(), kind: failureKindSchema, message: z.string() }),
]);
export type PlanResult = z.infer<typeof planResultSchema>;

export const loadPlanRpc = defineRpc({
  name: "factory-map.plan",
  input: z.object({}),
  output: planResultSchema,
});

/** The repository whose `.paseo/triggers/*.yml` is the checked-in side of the comparison. */
export const TRIGGER_REPOSITORY = "illuwa-soft/paseo-hub";
/** The Hub whose export is the running side. */
export const HUB_ORIGIN = "https://paseo-hub.illuwa.click";

/** The fields compared side by side, in the order the screen shows them. */
export const TRIGGER_FIELDS = ["enabled", "on", "filters", "agent", "repos", "headings"] as const;
export const triggerFieldSchema = z.enum(TRIGGER_FIELDS);
export type TriggerField = z.infer<typeof triggerFieldSchema>;

/**
 * One trigger as one side declares it, reduced to what the screen compares. The prompt itself never
 * crosses: only its heading outline does, so a prompt's text cannot reach the client or a log.
 */
export const triggerViewSchema = z.object({
  enabled: z.boolean().nullable(),
  /** Event names under `on`, sorted. */
  on: z.array(z.string()),
  /** Every leaf under each event, as `event.path: value`, sorted; key order and quoting do not count. */
  filters: z.array(z.string()),
  /** `run.agent` as `provider · model · mode · thinkingOptionId`, a missing part as `-`. */
  agent: z.string(),
  /** `run.github.repositories`. */
  repos: z.array(z.string()),
  /** The prompt's section lines: `# …`, `[…]`, or a short line ending in `:`. */
  headings: z.array(z.string()),
});
export type TriggerView = z.infer<typeof triggerViewSchema>;

/** A `~/` (or `$HOME/`) path a running trigger's prompt names, shown as `~/…`, and whether it exists. */
export const pathRefSchema = z.object({ path: z.string(), exists: z.boolean() });
export type PathRef = z.infer<typeof pathRefSchema>;

export const triggerRowSchema = z.object({
  name: z.string(),
  repo: triggerViewSchema.nullable(),
  hub: triggerViewSchema.nullable(),
  /** Fields whose values differ; empty when both sides agree or only one side was read. */
  drift: z.array(triggerFieldSchema),
  /** Present on one side only, when both sides were read. */
  only: z.enum(["repo", "hub"]).nullable(),
  /** References in the running prompt; empty unless the Hub side has the trigger enabled. */
  refs: z.array(pathRefSchema),
});
export type TriggerRow = z.infer<typeof triggerRowSchema>;

export const triggerFailureKindSchema = z.enum(["spawn", "exit", "json", "yaml", "schema", "files"]);
export type TriggerFailureKind = z.infer<typeof triggerFailureKindSchema>;

export const sideSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), source: z.string(), count: z.number() }),
  z.object({ status: z.literal("error"), source: z.string(), kind: triggerFailureKindSchema, message: z.string() }),
]);
export type SideResult = z.infer<typeof sideSchema>;

export const triggersResultSchema = z.object({
  ranAt: z.string(),
  repo: sideSchema,
  hub: sideSchema,
  /** Drift is only judged when both sides were read; otherwise every row would look one-sided. */
  compared: z.boolean(),
  triggers: z.array(triggerRowSchema),
});
export type TriggersResult = z.infer<typeof triggersResultSchema>;

export const loadTriggersRpc = defineRpc({
  name: "factory-map.triggers",
  input: z.object({}),
  output: triggersResultSchema,
});
