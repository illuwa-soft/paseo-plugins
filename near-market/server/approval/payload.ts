import { createHash } from "node:crypto";
import { APPROVAL_POLICY } from "../../shared/approval";

/**
 * near-market.canonical-json.v1: the serialization every approval hash is computed over.
 *
 * - Object keys are sorted by UTF-16 code unit at every depth.
 * - Strings are written as JSON.stringify writes them; their content is never trimmed, rewrapped
 *   or Unicode-normalized, so a proposal hashes exactly as it was read.
 * - Numbers must be safe integers; amounts travel as decimal strings, never as numbers.
 * - `undefined`, functions, symbols, bigints, non-finite numbers and non-plain objects are refused,
 *   so a value can never be dropped silently. An optional field that is left out is written as
 *   `{ "state": "omitted" }` by the caller, never as a missing key or as null.
 */
export function canonicalV1(value: unknown): string {
  return write(value, "$");
}

function write(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": return JSON.stringify(value);
    case "boolean": return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value)) throw new Error(`canonical_number:${path}`);
      return String(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((item, index) => write(item, `${path}[${index}]`)).join(",")}]`;
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) throw new Error(`canonical_object:${path}`);
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      return `{${keys.map((key) => `${JSON.stringify(key)}:${write(record[key], `${path}.${key}`)}`).join(",")}}`;
    }
    default: throw new Error(`canonical_type:${path}`);
  }
}

/** SHA-256 of the UTF-8 bytes of a string, as lowercase hex. */
export function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

/** An optional bid field as the candidate fixes it: a value, or explicitly omitted. */
export type OptionalField<T> = { state: "omitted" } | { state: "value"; value: T };
export const omitted = { state: "omitted" } as const;
export const valued = <T>(value: T): OptionalField<T> => ({ state: "value", value });

/** The bid fields of the wire body. asSelf and handle are never sent on the agent-key path (#68). */
export interface BidFields {
  amount: string;
  proposal: string;
  slaSeconds: number;
  verifiableOffered: boolean;
  validUntil: OptionalField<string>;
  agentId: string;
}

/**
 * The exact request body #78 will send, as a string. The key order is fixed here and the string is
 * stored, so what was hashed is byte for byte what would be sent. JSON.stringify escapes only
 * quotes, backslashes and control characters, which JSON.parse turns back into the same proposal.
 */
export function wireBody(fields: BidFields): string {
  const body: Record<string, unknown> = {
    amount: fields.amount,
    proposal: fields.proposal,
    slaSeconds: fields.slaSeconds,
    verifiableOffered: fields.verifiableOffered,
  };
  if (fields.validUntil.state === "value") body.validUntil = fields.validUntil.value;
  body.agentId = fields.agentId;
  return JSON.stringify(body);
}

/** The bid path #78 posts to, relative to MARKET_API_BASE. */
export function bidPath(jobId: string): string {
  return `jobs/${encodeURIComponent(jobId)}/bids`;
}

/**
 * The payload hash binds the candidate content, the request method, path and body hash, and the
 * display and evidence snapshot hashes, under an explicit schema and canonical version.
 */
export function payloadHashOf(content: Record<string, unknown>): string {
  return sha256Text(canonicalV1({ canonical: APPROVAL_POLICY.canonical, schema: APPROVAL_POLICY.version, content }));
}
