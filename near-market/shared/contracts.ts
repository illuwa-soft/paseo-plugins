import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// The webhook listener's loopback address; the settings label and the server share it.
export const WEBHOOK_HOST = "127.0.0.1";
export const WEBHOOK_PORT = 8787;
export const WEBHOOK_PREFIX = "/hooks/market.near.ai/";
export const WEBHOOK_PUBLIC_ORIGIN = "https://paseo.illuwa.click";
export const MARKET_API_BASE = "https://market.near.ai/v1/";
export const ASSIGNMENTS_PAGE_SIZE = 100;

export function webhookPath(handle: string): string {
  return WEBHOOK_PREFIX + encodeURIComponent(handle);
}

export function assignmentsPagePath(offset: number): string {
  return `agents/me/assignments?status=all&limit=${ASSIGNMENTS_PAGE_SIZE}&offset=${offset}`;
}

export const configSchema = z.object({
  category: z.string().trim().optional(),
  enabled: z.boolean().default(false),
  handle: z.string().trim().min(1).default("illuwa-soft"),
  bitwardenFolder: z.string().trim().min(1).default("env/near_market/illuwa-soft"),
  bitwardenItem: z.string().trim().min(1).default("NEAR_MARKET_AAT"),
  provider: z.string().trim().min(1).default("claude"),
  model: z.string().trim().default(""),
  mode: z.string().trim().min(1).default("auto"),
  pollSeconds: z.number().int().min(30).max(3600).default(300),
  webhookEnabled: z.boolean().default(false),
  webhookSecretItem: z.string().trim().min(1).default("NEAR_MARKET_WHSEC"),
});
export type Config = z.infer<typeof configSchema>;
export const settingsSchema = configSchema.extend({
  profiles: z.array(configSchema).refine(
    (profiles) => new Set(profiles.map(({ handle }) => handle)).size === profiles.length,
    "Duplicate profile handle",
  ).optional(),
});
export type Settings = z.infer<typeof settingsSchema>;
export const configuredProfiles = ({ profiles, ...legacy }: Settings): Config[] => profiles ?? [legacy];
export const preferences = defineSettings({ id: "worker", scope: "host", version: 1, schema: settingsSchema });
export const statusSchema = z.object({
  phase: z.string(),
  lastPollAt: z.number().nullable(),
  nextPollAt: z.number().nullable(),
  assignments: z.array(z.object({ id: z.string(), phase: z.string(), agentId: z.string().nullable(), attempts: z.number(), nextAttemptAt: z.number() })),
  webhook: z.object({
    phase: z.string(),
    lastDeliveryAt: z.number().nullable(),
    lastResult: z.string().nullable(),
    consecutiveFailures: z.number(),
  }).optional(),
});
export const readStatus = defineRpc({ name: "market.status", input: z.object({}), output: statusSchema });
export type Status = z.infer<typeof statusSchema>;
export type WebhookStatus = NonNullable<Status["webhook"]>;

const amount = z.object({ value: z.string(), token: z.string().nullable() });
const bid = z.object({ at: z.number().nullable(), amount: amount.nullable() });
const historyEntry = z.object({ at: z.number(), event: z.string(), round: z.number().optional() });
const jobStatus = z.object({
  id: z.string(),
  jobId: z.string().nullable(),
  assignmentId: z.string().nullable(),
  title: z.string(),
  amount: amount.nullable(),
  bid: bid.nullable(),
  result: z.enum(["assigned", "won", "lost", "failed"]).nullable(),
  state: z.string(),
  group: z.enum(["action", "progress", "finished"]),
  round: z.number().nullable(),
  changes: z.number(),
  testRun: z.boolean(),
  autoAcceptAt: z.number().nullable(),
  agentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  canRework: z.boolean(),
  history: z.array(historyEntry),
  // Whose name a bid row was placed under; assignment rows leave it out.
  principal: z.enum(["agent-verified", "agent-unverified", "unknown"]).optional(),
});
/**
 * Why a key's identity is not verified: no agent id in its own records, records or the public
 * profile disagreeing, a profile that matches only by handle, an unreadable profile, or a key
 * that was replaced and not yet checked again.
 */
export const BINDING_REASONS = ["no-evidence", "evidence-mismatch", "handle-only", "profile-unavailable", "key-rotated"] as const;
export type BindingReason = typeof BINDING_REASONS[number];
/** The web page listing bids placed as the person (Myself), which an agent key cannot read. */
export const MYSELF_BIDS_URL = "https://market.near.ai/building/bids";
/**
 * What the bid tab covers and how fresh it is. The list only ever holds bids placed under the
 * connected agent key; bids placed on the web as Myself are outside it.
 */
const bidScope = z.object({
  scope: z.literal("agent"),
  // Whether the key's market identity was matched by agent id (#72); a handle alone never verifies it.
  principal: z.enum(["verified", "needs-check"]),
  // The verified handle; null whenever principal is needs-check.
  handle: z.string().nullable(),
  // Why the identity still needs a check; null when verified or before the first check.
  principalReason: z.enum(BINDING_REASONS).nullable().default(null),
  // The last bid read: null before the first one finishes or while the key cannot be read.
  result: z.enum(["ok", "auth-failed", "unavailable"]).nullable(),
  // ready once the key was read, missing for an absent or malformed key, locked for a locked vault.
  key: z.enum(["unknown", "ready", "missing", "locked"]),
  lastSuccessAt: z.number().nullable(),
  // The rows are the last successful list, kept after a later read failed.
  stale: z.boolean(),
});
const profileStatus = statusSchema.omit({ assignments: true }).extend({
  handle: z.string(),
  category: z.string(),
  querying: z.boolean(),
  connection: z.enum(["connected", "vault-locked", "poll-failed"]).nullable(),
  openBids: z.number().nullable(),
  workspaceId: z.string().nullable(),
  jobs: z.array(jobStatus),
  bids: z.array(jobStatus).default([]),
  bidScope,
});
const dashboard = z.object({ profiles: z.array(profileStatus) });
export type Dashboard = z.infer<typeof dashboard>;
export type ProfileStatus = z.infer<typeof profileStatus>;
export type JobStatus = z.infer<typeof jobStatus>;
export type BidScope = z.infer<typeof bidScope>;
export const readDashboard = defineRpc({ name: "market.dashboard", input: z.object({}), output: dashboard });
export const queryProfiles = defineRpc({ name: "market.query", input: z.object({ handle: z.string().optional() }), output: dashboard });
export const startRework = defineRpc({ name: "market.rework", input: z.object({ handle: z.string(), assignmentId: z.string().uuid() }), output: z.object({ started: z.boolean() }) });
export const openMarketWorkspace = defineRpc({
  name: "market.workspace",
  input: z.object({ handle: z.string() }),
  output: z.object({ workspaceId: z.string().nullable() }),
});
