import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const cleanupSchema = z.object({
  // "preview" computes and records the plan; only "execute" archives or resumes anything.
  mode: z.enum(["preview", "execute"]).default("preview"),
  pinTtlEnabled: z.boolean().default(true),
  pinTtlHours: z.number().int().min(1).max(720).default(24),
  aiIdleEnabled: z.boolean().default(true),
  aiIdleMinutes: z.number().int().min(1).max(1440).default(10),
  resumeEnabled: z.boolean().default(true),
  intervalMinutes: z.number().int().min(5).max(1440).default(60),
});

export const cleanupSettings = defineSettings({
  id: "cleanup",
  scope: "host",
  version: 1,
  schema: cleanupSchema,
});

export type CleanupSettings = z.output<typeof cleanupSchema>;

export const DEFAULT_SETTINGS: CleanupSettings = cleanupSchema.parse({});

/** Protections the planner always applies, whatever the settings say. Shown read-only. */
export const FIXED_PROTECTIONS: readonly { label: string; hint: string }[] = [
  { label: "사람 답을 기다리는 에이전트", hint: "미해결 질문이나 확인 요청이 있으면 보관하지 않습니다." },
  { label: "실행 중인 에이전트", hint: "idle 또는 closed 상태만 보관 대상입니다." },
  { label: "현재 세션", hint: "정리를 실행한 에이전트 자신(PASEO_AGENT_ID)은 건드리지 않습니다." },
  { label: "터미널·백그라운드 워크스페이스", hint: "터미널이 열려 있거나 background 워크스페이스는 유지합니다." },
  { label: "커밋 안 됐거나 푸시 안 된 worktree", hint: "변경이 남았거나 어느 원격에도 없는 커밋이 있으면 유지합니다." },
  { label: "고정(pin)한 워크스페이스", hint: "고정 워크스페이스와 그 안의 에이전트는 유지합니다." },
];
