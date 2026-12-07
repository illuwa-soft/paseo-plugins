import { createHash } from "node:crypto";
import { APPROVAL_POLICY } from "../../shared/approval";
import { MARKET_API_BASE } from "../../shared/contracts";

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
 *
 * Contract for #78: it sends the stored `record.wireBody` string as the fetch body exactly as it is,
 * and never parses and re-serializes it.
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
 * The absolute URL and Content-Type a bid is posted with (#78). Neither is part of the payload hash
 * under approved-bid-v1: the hash binds the method, the path and the body hash, and these two are
 * code constants. The submission writes both into its consume event before sending.
 */
export const BID_CONTENT_TYPE = "application/json";
export function bidUrl(jobId: string): string { return `${MARKET_API_BASE}${bidPath(jobId)}`; }

/**
 * The payload hash binds the candidate content, the request method, path and body hash, and the
 * display and evidence snapshot hashes, under an explicit schema and canonical version.
 */
export function payloadHashOf(content: Record<string, unknown>): string {
  return sha256Text(canonicalV1({ canonical: APPROVAL_POLICY.canonical, schema: APPROVAL_POLICY.version, content }));
}

const isField = (value: unknown): value is OptionalField<unknown> => typeof value === "object" && value !== null
  && ((value as { state?: unknown }).state === "omitted" || (value as { state?: unknown }).state === "value");

/**
 * The wire body the `bid` section of a candidate's content describes. A stored record is only
 * trusted when its wire body is this exact string; anything malformed throws.
 */
export function wireBodyOf(bid: unknown): string {
  const record = bid as Record<string, unknown> | null;
  if (typeof record !== "object" || record === null) throw new Error("approval_bid_malformed");
  const { amount, proposal, slaSeconds, verifiableOffered, validUntil, agentId, asSelf, handle } = record;
  if (typeof amount !== "string" || typeof proposal !== "string" || typeof slaSeconds !== "number" || typeof verifiableOffered !== "boolean"
    || !isField(validUntil) || !isField(agentId) || agentId.state !== "value" || typeof agentId.value !== "string"
    || (validUntil.state === "value" && typeof validUntil.value !== "string")
    || !isField(asSelf) || asSelf.state !== "omitted" || !isField(handle) || handle.state !== "omitted") throw new Error("approval_bid_malformed");
  return wireBody({ amount, proposal, slaSeconds, verifiableOffered, validUntil: validUntil as OptionalField<string>, agentId: agentId.value });
}
