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
