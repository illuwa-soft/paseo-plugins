import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const resultSchema = z.enum(["archive", "keep", "resume"]);
export type CleanupResult = z.infer<typeof resultSchema>;

/** One line of the preview tree, in depth-first order inside its project. */
export const treeRowSchema = z.object({
  type: z.enum(["workspace", "agent"]),
  id: z.string(),
  name: z.string(),
  depth: z.number().int(),
  /** Index of the enclosing row in the same project, or -1 for a root. */
  parent: z.number().int(),
  result: resultSchema,
  reason: z.string(),
  hours: z.number().nullable(),
  pinned: z.boolean(),
  kind: z.string().nullable(),
});
export type TreeRow = z.infer<typeof treeRowSchema>;

export const countsSchema = z.object({
  agentsArchive: z.number().int(),
  agentsKeep: z.number().int(),
  agentsResume: z.number().int(),
  workspacesArchive: z.number().int(),
  workspacesKeep: z.number().int(),
  pinned: z.number().int(),
});
export type Counts = z.infer<typeof countsSchema>;

export const projectSchema = z.object({
  project: z.string(),
  counts: countsSchema,
  rows: z.array(treeRowSchema),
});
export type ProjectTree = z.infer<typeof projectSchema>;

export const actionSchema = z.object({
  action: z.enum(["archive", "archive-workspace", "resume"]),
  id: z.string(),
  reason: z.string(),
  name: z.string(),
});
export type PlannedAction = z.infer<typeof actionSchema>;

export const previewSchema = z.object({
  generatedAt: z.string(),
  thresholds: z.object({
    aiIdleMinutes: z.number().nullable(),
    pinTtlHours: z.number().nullable(),
    resume: z.boolean(),
    aiErrorHours: z.number().nullable(),
  }),
  counts: countsSchema,
  projects: z.array(projectSchema),
  actions: z.array(actionSchema),
});
export type Preview = z.infer<typeof previewSchema>;

export const previewRpc = defineRpc({
  name: "cleanup.preview",
  // refresh: false answers from the last plan when it is recent enough.
  input: z.object({ refresh: z.boolean().default(false) }),
  output: previewSchema,
});

export const historyEntrySchema = z.object({
  id: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  trigger: z.enum(["schedule", "manual"]),
  mode: z.enum(["preview", "execute"]),
  outcome: z.enum(["ok", "partial", "locked", "error"]),
  error: z.string().nullable(),
  counts: countsSchema.nullable(),
  actions: z.array(actionSchema.extend({ ok: z.boolean().nullable() })),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const runNowRpc = defineRpc({
  name: "cleanup.run",
  input: z.object({}),
  output: historyEntrySchema,
});

export const historyRpc = defineRpc({
  name: "cleanup.history",
  input: z.object({ limit: z.number().int().min(1).max(200).default(20) }),
  output: z.object({
    entries: z.array(historyEntrySchema),
    nextRunAt: z.string().nullable(),
    running: z.boolean(),
    mode: z.enum(["preview", "execute"]),
  }),
});

/** Korean label of a planner reason code. Thresholded codes carry their number. */
export function reasonLabel(reason: string): string {
  const fixed: Record<string, string> = {
    self: "현재 세션",
    "waiting-human": "사람 답 대기",
    pinned: "고정",
    background: "백그라운드",
    terminal: "터미널 있음",
    "live-agent": "남는 에이전트 있음",
    "ttl-not-reached": "보관 시간 미도달",
    "worktree-unsafe": "worktree 미커밋·미푸시",
    "child-kept": "자식 워크스페이스 유지",
    "not-listed": "목록 밖",
    "ai-idle-off": "AI 유휴 규칙 꺼짐",
    "ai-idle-not-reached": "AI 유휴 시간 미도달",
    "human-origin": "사람이 만든 에이전트",
    "pin-ttl-off": "고정 TTL 규칙 꺼짐",
    "usage-limit-reset": "사용량 한도 해제 후 재개",
    "no-rule": "해당 규칙 없음",
  };
  const known = fixed[reason];
  if (known) return known;
  if (reason.startsWith("status:")) return `상태 ${reason.slice("status:".length)}`;
  const idle = /^ai-idle-(.+)m$/.exec(reason);
  if (idle) return `AI 유휴 ${idle[1]}분`;
  const error = /^ai-error-(.+)h$/.exec(reason);
  if (error) return `AI 오류 ${error[1]}시간`;
  const agent = /^unpinned-idle-(.+)h$/.exec(reason);
  if (agent) return `비고정 유휴 ${agent[1]}시간`;
  const empty = /^unpinned-empty-(.+)h$/.exec(reason);
  if (empty) return `비고정 빈 워크스페이스 ${empty[1]}시간`;
  return reason;
}
