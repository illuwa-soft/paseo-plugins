import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

import { BoardItemSchema } from "./board";

/**
 * How one organisation's fetch ended. `capped` means GitHub reported more open
 * issues than search can page through (1,000), `partial` that fewer distinct
 * issues arrived than GitHub counted; both still carry what did arrive.
 */
export const OrgBoardStatusSchema = z.enum(["ok", "partial", "capped", "error"]);

export type OrgBoardStatus = z.output<typeof OrgBoardStatusSchema>;

/** One organisation's open issues — the answer to `org-board.load`. */
export const OrgBoardResultSchema = z.object({
  items: z.array(BoardItemSchema),
  /** The total GitHub's search reported, which may exceed what was received. */
  issueCount: z.number().int().min(0),
  /** Distinct issues received, deduplicated by node id. */
  received: z.number().int().min(0),
  status: OrgBoardStatusSchema,
  /** A sentence a person can act on when `status` is `error`, null otherwise. */
  error: z.string().nullable(),
  fetchedAt: z.number(),
});

export type OrgBoardResult = z.output<typeof OrgBoardResultSchema>;

export const loadOrgBoard = defineRpc({
  name: "org-board.load",
  input: z.object({
    /** An organisation login; `@` and case are normalised on the server too. */
    org: z.string(),
    /** Bypass the server's per-organisation cache. */
    force: z.boolean().default(false),
  }),
  output: OrgBoardResultSchema,
});

/**
 * The one spelling an organisation is stored and cached under: no leading `@`,
 * no surrounding space, lower case. GitHub logins are case-insensitive, so
 * `@Illuwa-Soft` and `illuwa-soft` are the same organisation.
 */
export function normalizeOrgLogin(input: string): string {
  return input.trim().replace(/^@+/, "").trim().toLowerCase();
}
