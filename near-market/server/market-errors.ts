/**
 * The market error boundary (#69): the only fields any server module keeps from a market error body.
 * Recommendation runs and bid submissions both read error bodies through this module, so neither
 * depends on the other to decide what an error body may contribute.
 */

/** The fields a market error body may leave behind: an error code and a request id, nothing else. */
export interface MarketErrorFields { code: string | null; requestId: string | null }

// Error codes and request ids are short tokens; anything else could be free text and is dropped.
const errorToken = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length <= max && /^[A-Za-z0-9._:-]+$/.test(value) ? value : null;

/** The allowed fields of a market error body: a code and a request id, each only when it is a plain token. */
export function marketErrorFields(body: string): MarketErrorFields {
  let json: unknown;
  try { json = JSON.parse(body); } catch { return { code: null, requestId: null }; }
  if (typeof json !== "object" || json === null) return { code: null, requestId: null };
  const record = json as Record<string, unknown>;
  const nested = typeof record.error === "object" && record.error !== null ? record.error as Record<string, unknown> : {};
  return {
    code: errorToken(record.code, 64) ?? errorToken(nested.code, 64) ?? errorToken(record.error, 64),
    requestId: errorToken(record.requestId, 128) ?? errorToken(record.request_id, 128) ?? errorToken(nested.requestId, 128),
  };
}
