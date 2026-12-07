import { lstat, open } from "node:fs/promises";
import type { z } from "zod";
import { RESULT_POLICY, researchCheckpoint, researchResult, type RejectionCode, type ResearchCheckpoint, type ResearchResult } from "../../shared/research-status";
import { canonical, sha256 } from "../recommend/canonical";

/**
 * What a returned file must answer to: the claim's request, the attempt it ran as and the bundle it
 * ran on. The earlier attempts tell a file one of them left apart from a file of no attempt at all.
 */
export interface Expected { requestId: string; attemptId: string; inputHash: string; previous: readonly { attemptId: string; number: number }[] }

export type Verified<T> = { ok: true; value: T } | { ok: false; code: RejectionCode; detail: string } | { ok: false; code: "absent" };

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

/** The SHA-256 a returned document must carry: the canonical JSON of every key but `resultHash`. */
export function resultHashOf(document: Record<string, unknown>): string {
  const { resultHash: _hash, ...content } = document;
  return sha256(canonical(content));
}

/**
 * Reads one returned file and checks it in order: a regular file (no symlink), at most the policy
 * size (checked before reading), JSON, the strict schema, then request, attempt, input and content
 * hash. Each refusal names one code and a detail that quotes no file content.
 */
async function verify<T extends { requestId: string; attemptId: string; inputHash: string; resultHash: string }>(
  path: string, schema: z.ZodType<T>, expected: Expected,
): Promise<Verified<T>> {
  let size: number;
  try {
    const stat = await lstat(path);
    if (!stat.isFile()) return { ok: false, code: "not_regular_file", detail: "일반 파일이 아님(심볼릭 링크·디렉터리 거절)" };
    size = stat.size;
  } catch (error) {
    if (isCode(error, "ENOENT")) return { ok: false, code: "absent" };
    return { ok: false, code: "unreadable", detail: "파일 정보를 읽지 못함" };
  }
  if (size > RESULT_POLICY.maxBytes) return { ok: false, code: "too_large", detail: `${size} bytes > ${RESULT_POLICY.maxBytes} bytes` };

  let text: string;
  try {
    // Read through one descriptor and re-check its size, so a file that grew after lstat is refused too.
    const file = await open(path, "r");
    try {
      const opened = await file.stat();
      if (!opened.isFile()) return { ok: false, code: "not_regular_file", detail: "일반 파일이 아님" };
      if (opened.size > RESULT_POLICY.maxBytes) return { ok: false, code: "too_large", detail: `${opened.size} bytes > ${RESULT_POLICY.maxBytes} bytes` };
      const buffer = Buffer.alloc(RESULT_POLICY.maxBytes + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > RESULT_POLICY.maxBytes) return { ok: false, code: "too_large", detail: `> ${RESULT_POLICY.maxBytes} bytes` };
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally { await file.close(); }
  } catch { return { ok: false, code: "unreadable", detail: "파일을 읽지 못함" }; }

  let json: unknown;
  try { json = JSON.parse(text); } catch { return { ok: false, code: "invalid_json", detail: "JSON 파싱 실패" }; }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || (issue.code === "unrecognized_keys" ? `+${issue.keys.join(",")}` : "(root)")))];
    return { ok: false, code: "schema_violation", detail: fields.slice(0, 8).join(", ") };
  }
  const value = parsed.data;
  if (value.requestId !== expected.requestId) return { ok: false, code: "request_mismatch", detail: "requestId가 claim과 다름" };
  if (value.attemptId !== expected.attemptId) {
    // The detail names only what the server knows, so it neither quotes the file nor changes between polls.
    const earlier = expected.previous.find((attempt) => attempt.attemptId === value.attemptId);
    return earlier
      ? { ok: false, code: "stale_previous_attempt", detail: `이전 시도 ${earlier.number}의 파일 — 현재 시도 결과 아님` }
      : { ok: false, code: "attempt_mismatch", detail: "attemptId가 현재 시도와 다름" };
  }
  if (value.inputHash !== expected.inputHash) return { ok: false, code: "input_hash_mismatch", detail: "inputHash가 bundleHash와 다름" };
  if (resultHashOf(json as Record<string, unknown>) !== value.resultHash) return { ok: false, code: "hash_mismatch", detail: "resultHash가 내용의 SHA-256과 다름" };
  return { ok: true, value };
}

/** A research-result-v1 file as the executor left it. */
export function verifyResult(path: string, expected: Expected): Promise<Verified<ResearchResult>> {
  return verify(path, researchResult, expected);
}

/** A research-checkpoint-v1 file as the executor left it. */
export function verifyCheckpoint(path: string, expected: Expected): Promise<Verified<ResearchCheckpoint>> {
  return verify(path, researchCheckpoint, expected);
}
