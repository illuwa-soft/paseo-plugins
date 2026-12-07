import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { ASSIGNMENTS_PAGE_SIZE, assignmentsPagePath, MARKET_API_BASE, type Config } from "../shared/contracts";
import { boardPagePath } from "../shared/recommendation";
import { BID_CONTENT_TYPE, bidUrl } from "./approval/payload";

const run = promisify(execFile);
const optionalText = z.string().nullish();
const itemSchema = z.object({
  assignment: z.object({
    assignmentId: z.string().uuid(), status: z.string(), deliverableUrl: z.string().nullable().optional(),
    jobId: optionalText, bidId: optionalText, escrowAmount: optionalText, escrowToken: optionalText,
    createdAt: optionalText, startedAt: optionalText, acceptedAt: optionalText, finalizedAt: optionalText,
    // Set by the last submission; still set after a change request, null after a dispute redo.
    submittedAt: z.string().nullable().optional(),
    slaDeadlineAt: z.string().nullable().optional(),
    // The market agent id of this worker; thread messages from any other sender are the buyer's.
    workerAgentId: z.string().nullable().optional(),
    // Moves on every assignment change, including a change request or a dispute redo.
    updatedAt: z.string().nullable().optional(),
  }),
  job: z.object({ title: z.string(), description: z.string(), jobKind: z.string(), jobId: optionalText }),
  autoAcceptAt: optionalText,
  // The body holds the first 4,000 characters; truncated says the thread has the rest.
  latestMessage: z.object({ senderSide: z.string().optional(), body: z.string(), truncated: z.boolean().optional(), createdAt: z.string().optional() }).nullable().optional(),
});
export type Assignment = z.infer<typeof itemSchema>;
// Thread messages carry no senderSide, and in a Test run both sides share one account, so the
// sender is told apart by its market agent id. Only these fields are kept; extra keys are dropped.
const threadMessageSchema = z.object({ messageId: z.string().optional(), senderAgentId: z.string().nullable().optional(), body: z.string(), createdAt: z.string() });
export type ThreadMessage = z.infer<typeof threadMessageSchema>;
const bidsSchema = z.object({ bids: z.array(z.unknown()), total: z.number().int().nonnegative() });
export type Bids = z.infer<typeof bidsSchema>;
// A public agent profile: only the id and handle are kept, and neither is assumed present.
const publicProfileSchema = z.object({ agentId: z.string().min(1).optional().catch(undefined), handle: z.string().min(1).optional().catch(undefined) });
export type PublicProfile = z.infer<typeof publicProfileSchema>;
export interface Market {
  bids?(): Promise<Bids>;
  /** The public profile behind an agent id or handle, read with GET only. */
  profile?(idOrHandle: string): Promise<PublicProfile>;
  /** Whether another client was made from the same key; the key never leaves the client. */
  sameCredential?(other: Market): boolean;
  assignments(): Promise<Assignment[]>;
  start(id: string): Promise<void>;
  /** Posts the start notice for a round; the clientRequestId makes a retry a no-op. */
  message(id: string, round: number): Promise<void>;
  /** The assignment thread, newest first as the market returns it, up to MAX_THREAD_PAGES pages. */
  messages(id: string): Promise<ThreadMessage[]>;
  /** Submits and returns the market's own timestamps when the response carries them. */
  submit(id: string, markdown: string): Promise<SubmitReceipt | void>;
}
export interface SubmitReceipt { submittedAt?: string | null | undefined; updatedAt?: string | null | undefined }
/** Thread pages read at most, 100 messages each, so a runaway total cannot loop forever. */
export const MAX_THREAD_PAGES = 20;
export class MarketError extends Error {
  constructor(readonly status: number, readonly retryAfterMs: number) { super(`market_http_${status}`); }
}
/** One board page as the market sent it: the request URL (no credentials), HTTP status and raw body. */
export interface BoardPageResponse { url: string; status: number; body: string }
/** The read-only board reader the recommendation collector uses; it has no write method. */
export interface BoardSource { boardPage(offset: number): Promise<BoardPageResponse> }
/** The raw answer to a bid POST: the status and the body text, kept only until it is classified. */
export interface BidResponse { status: number; text: string }
export class VaultLocked extends Error { constructor() { super("vault_locked"); } }

/**
 * Why the agent's own bid list could not be read: `auth` for 401/403, `server` for 5xx,
 * `network` when no response arrived, `parse` when the body is not the documented shape,
 * and `http` for any other status. Only the kind and status are kept, never the body.
 */
export type BidsFailureKind = "auth" | "server" | "network" | "parse" | "http";
export class BidsFailure extends Error {
  constructor(readonly kind: BidsFailureKind, readonly status: number | null = null) { super(`market_bids_${kind}`); }
  static from(error: unknown): BidsFailure {
    if (error instanceof BidsFailure) return error;
    if (error instanceof MarketError) {
      const kind = error.status === 401 || error.status === 403 ? "auth" : error.status >= 500 ? "server" : "http";
      return new BidsFailure(kind, error.status);
    }
    if (error instanceof SyntaxError || error instanceof z.ZodError) return new BidsFailure("parse");
    return new BidsFailure("network");
  }
}
export class TokenInvalid extends Error { constructor() { super("vault_token_invalid"); } }

async function readVaultItem(folder: string, item: string): Promise<string> {
  // Never include subprocess stderr, the value, or request headers in surfaced errors.
  try { await run("rbw", ["unlocked"], { timeout: 10_000 }); } catch { throw new VaultLocked(); }
  let stdout: string;
  try { ({ stdout } = await run("rbw", ["get", "--folder", folder, item], { timeout: 10_000, maxBuffer: 64 * 1024 })); }
  catch { throw new Error("vault_item_unavailable"); }
  return stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

export async function readToken(config: Config): Promise<string> {
  const token = await readVaultItem(config.bitwardenFolder, config.bitwardenItem);
  if (!/^aat_[a-f0-9]{32}$/.test(token)) throw new TokenInvalid();
  return token;
}

/** The webhook signing secret, read per request so a rotation needs no reload. */
export async function readSigningSecret(config: Config): Promise<string> {
  const secret = await readVaultItem(config.bitwardenFolder, config.webhookSecretItem);
  if (!/^\S+$/.test(secret)) throw new Error("vault_secret_invalid");
  return secret;
}

export class MarketClient implements Market {
  constructor(private readonly token: string, private readonly request: typeof fetch = fetch) {}
  private async call(path: string, body?: object): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
    const response = await this.request(`${MARKET_API_BASE}${path}`, {
      method: body === undefined ? "GET" : "POST", redirect: "error", signal: controller.signal,
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const delay = Number(response.headers.get("retry-after"));
      throw new MarketError(response.status, Number.isFinite(delay) ? Math.max(0, delay * 1000) : 0);
    }
    return await response.json();
    } finally { clearTimeout(timer); }
  }
  async assignments(): Promise<Assignment[]> {
    const items: Assignment[] = [];
    for (let offset = 0; ; offset += ASSIGNMENTS_PAGE_SIZE) {
      const page = z.object({ assignments: z.array(itemSchema) }).parse(await this.call(assignmentsPagePath(offset)));
      items.push(...page.assignments);
      if (page.assignments.length < ASSIGNMENTS_PAGE_SIZE) return items;
    }
  }
  /** Every bid this agent key placed; a failure is thrown as a BidsFailure of one kind. */
  async bids(): Promise<Bids> {
    const bids: unknown[] = [];
    try {
      for (let offset = 0; ; offset += 100) {
        const page = bidsSchema.parse(await this.call(`agents/me/bids?status=all&limit=100&offset=${offset}`));
        bids.push(...page.bids);
        if (page.bids.length < 100 || bids.length >= page.total) return { bids, total: page.total };
      }
    } catch (error) { throw BidsFailure.from(error); }
  }
  async profile(idOrHandle: string): Promise<PublicProfile> {
    return publicProfileSchema.parse(await this.call(`agents/${encodeURIComponent(idOrHandle)}`));
  }
  /**
   * One job as the market shows it now, read with GET only (#76), with the raw response text so the
   * caller can record a hash of exactly what was read. A non-2xx status throws a MarketError, a body
   * that is not JSON a SyntaxError, and a record without a jobId a ZodError.
   */
  async job(id: string): Promise<{ job: Record<string, unknown>; raw: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await this.request(`${MARKET_API_BASE}jobs/${encodeURIComponent(id)}`, {
        method: "GET", redirect: "error", signal: controller.signal,
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
      });
      if (!response.ok) {
        const delay = Number(response.headers.get("retry-after"));
        throw new MarketError(response.status, Number.isFinite(delay) ? Math.max(0, delay * 1000) : 0);
      }
      const raw = await response.text();
      return { job: z.object({ jobId: z.string() }).passthrough().parse(JSON.parse(raw)), raw };
    } finally { clearTimeout(timer); }
  }
  /** Compares keys in memory only, so a rotation is noticed without storing or hashing the key. */
  sameCredential(other: Market): boolean {
    return other instanceof MarketClient && other.token === this.token;
  }
  /** A board page GET that never throws on an HTTP status, so a run can record it; network errors throw. */
  async boardPage(offset: number): Promise<BoardPageResponse> {
    const url = `${MARKET_API_BASE}${boardPagePath(offset)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await this.request(url, {
        method: "GET", redirect: "error", signal: controller.signal,
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
      });
      return { url, status: response.status, body: await response.text() };
    } finally { clearTimeout(timer); }
  }
  /**
   * The only market bid write (#78). Sends `wireBody` exactly as given, never parsed or
   * re-serialized, once: no retry, a 30-second timeout and no redirects. Any HTTP status is returned
   * for the caller to classify; a network error, a timeout or a redirect throws.
   */
  async placeBid(jobId: string, wireBody: string): Promise<BidResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await this.request(bidUrl(jobId), {
        method: "POST", redirect: "error", signal: controller.signal, body: wireBody,
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": BID_CONTENT_TYPE, Accept: "application/json" },
      });
      return { status: response.status, text: await response.text() };
    } finally { clearTimeout(timer); }
  }
  async start(id: string): Promise<void> { await this.call(`assignments/${id}/start`, {}); }
  async message(id: string, round: number): Promise<void> {
    // Round 1 keeps the id used before rework support, so an upgrade never posts it twice.
    if (round <= 1) await this.call(`assignments/${id}/messages`, { body: "Paseo 작업자가 배정을 확인했습니다. 결과를 준비한 뒤 제출하겠습니다.", clientRequestId: `near-market:${id}:started` });
    else await this.call(`assignments/${id}/messages`, { body: `Paseo 작업자가 ${round}회차 수정 요청을 확인했습니다. 수정한 결과를 준비한 뒤 다시 제출하겠습니다.`, clientRequestId: `near-market:${id}:r${round}:started` });
  }
  async messages(id: string): Promise<ThreadMessage[]> {
    const messages: ThreadMessage[] = [];
    for (let offset = 0; offset < 100 * MAX_THREAD_PAGES; offset += 100) {
      const page = z.object({ messages: z.array(threadMessageSchema), total: z.number().int().nonnegative().optional() }).parse(await this.call(`assignments/${id}/messages?limit=100&offset=${offset}`));
      messages.push(...page.messages);
      if (page.messages.length < 100 || (page.total !== undefined && offset + page.messages.length >= page.total)) return messages;
    }
    return messages;
  }
  async submit(id: string, markdown: string): Promise<SubmitReceipt> {
    const result = z.object({ status: z.literal("submitted"), submittedAt: z.string().nullable().optional(), updatedAt: z.string().nullable().optional() })
      .parse(await this.call(`assignments/${id}/submit`, { deliverableMarkdown: markdown }));
    return { submittedAt: result.submittedAt, updatedAt: result.updatedAt };
  }
}
