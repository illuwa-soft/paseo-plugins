import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const configSchema = z.object({
  enabled: z.boolean().default(false),
  handle: z.string().trim().min(1).default("illuwa-soft"),
  bitwardenFolder: z.string().trim().min(1).default("env/market.near.ai/illuwa-soft"),
  bitwardenItem: z.string().trim().min(1).default("NEAR_MARKET_AAT"),
  provider: z.string().trim().min(1).default("codex"),
  model: z.string().trim().default(""),
  mode: z.string().trim().min(1).default("auto"),
  pollSeconds: z.number().int().min(30).max(3600).default(300),
});
export type Config = z.infer<typeof configSchema>;
export const preferences = defineSettings({ id: "worker", scope: "host", version: 1, schema: configSchema });
export const statusSchema = z.object({
  phase: z.string(),
  lastPollAt: z.number().nullable(),
  nextPollAt: z.number().nullable(),
  assignments: z.array(z.object({ id: z.string(), phase: z.string(), agentId: z.string().nullable(), attempts: z.number(), nextAttemptAt: z.number() })),
});
export const readStatus = defineRpc({ name: "market.status", input: z.object({}), output: statusSchema });
export type Status = z.infer<typeof statusSchema>;
