import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { CRITERIA_NOTE_ID, CRITERIA_SECTION, REFERENCE_NOTE_ID, type InputBlockCode } from "../../shared/research";
import { canonical, sha256 } from "../recommend/canonical";

export const CRITERIA_SNAPSHOT_SCHEMA = "near-market.criteria-snapshot.v1";
export const CRITERIA_SNAPSHOT_FILE = "criteria-snapshot.json";

const section = z.object({ heading: z.string().min(1), retrievedAt: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), content: z.string() });
const note = z.object({
  noteId: z.string().min(1),
  title: z.string().default(""),
  /** How the operator read the note, e.g. the wiki tool and note id; never a credential. */
  readPath: z.string().default(""),
  retrievedAt: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  content: z.string(),
  sections: z.array(section).default([]),
});
const snapshotSchema = z.object({ schema: z.literal(CRITERIA_SNAPSHOT_SCHEMA), revision: z.string().min(1), notes: z.array(note) });
export type CriteriaSnapshot = z.infer<typeof snapshotSchema>;

export type SnapshotCheck =
  | { ok: true; snapshot: CriteriaSnapshot; criteriaHash: string }
  | { ok: false; code: InputBlockCode; detail: string };

/**
 * Credential shapes that must never travel in a bundle: market keys, webhook secrets, bearer headers, private keys.
 * The text scanned is JSON, where an escaped newline leaves a letter right before "Bearer", so no word boundary is required.
 */
const SECRET = /aat_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
export function containsSecret(text: string): boolean { return SECRET.test(text); }

/**
 * Reads and verifies the operator's criteria snapshot (#69). The plugin never reads the wiki itself:
 * the operator places the file in the profile's research directory. A missing file, a file that does
 * not parse, a missing note or section, or any hash that does not match the content blocks the input,
 * so research never proceeds on a stale summary.
 */
export async function readCriteriaSnapshot(root: string): Promise<SnapshotCheck> {
  let raw: string;
  try { raw = await readFile(join(root, CRITERIA_SNAPSHOT_FILE), "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { ok: false, code: "criteria_snapshot_missing", detail: CRITERIA_SNAPSHOT_FILE };
    return { ok: false, code: "criteria_snapshot_invalid", detail: "파일을 읽지 못함" };
  }
  let parsed: CriteriaSnapshot;
  try { parsed = snapshotSchema.parse(JSON.parse(raw)); }
  catch { return { ok: false, code: "criteria_snapshot_invalid", detail: `${CRITERIA_SNAPSHOT_SCHEMA} 형식이 아님` }; }
  for (const id of [CRITERIA_NOTE_ID, REFERENCE_NOTE_ID]) {
    if (!parsed.notes.some((entry) => entry.noteId === id)) return { ok: false, code: "criteria_snapshot_invalid", detail: `${id} 전문 없음` };
  }
  const criteria = parsed.notes.find((entry) => entry.noteId === CRITERIA_NOTE_ID);
  if (!criteria?.sections.some((entry) => entry.heading === CRITERIA_SECTION)) {
    return { ok: false, code: "criteria_snapshot_invalid", detail: `${CRITERIA_NOTE_ID}의 '${CRITERIA_SECTION}' 절 없음` };
  }
  for (const entry of parsed.notes) {
    if (sha256(entry.content) !== entry.sha256) return { ok: false, code: "criteria_hash_mismatch", detail: `${entry.noteId} 전문` };
    for (const part of entry.sections) {
      if (sha256(part.content) !== part.sha256) return { ok: false, code: "criteria_hash_mismatch", detail: `${entry.noteId} '${part.heading}' 절` };
      if (!entry.content.includes(part.content)) return { ok: false, code: "criteria_hash_mismatch", detail: `${entry.noteId} '${part.heading}' 절이 전문에 없음` };
    }
  }
  if (containsSecret(raw)) return { ok: false, code: "criteria_contains_secret", detail: "비밀값 형태의 문자열" };
  return { ok: true, snapshot: parsed, criteriaHash: sha256(canonical(parsed)) };
}
