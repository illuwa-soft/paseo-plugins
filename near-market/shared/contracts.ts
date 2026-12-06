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
  enabled: z.boolean().default(false),
  handle: z.string().trim().min(1).default("illuwa-soft"),
  bitwardenFolder: z.string().trim().min(1).default("env/near_market/illuwa-soft"),
  bitwardenItem: z.string().trim().min(1).default("NEAR_MARKET_AAT"),
  provider: z.string().trim().min(1).default("codex"),
  model: z.string().trim().default(""),
  mode: z.string().trim().min(1).default("auto"),
  pollSeconds: z.number().int().min(30).max(3600).default(300),
  webhookEnabled: z.boolean().default(false),
  webhookSecretItem: z.string().trim().min(1).default("NEAR_MARKET_WHSEC"),
});
export type Config = z.infer<typeof configSchema>;
export const preferences = defineSettings({ id: "worker", scope: "host", version: 1, schema: configSchema });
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
