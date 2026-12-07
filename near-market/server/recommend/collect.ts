import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MARKET_API_BASE } from "../../shared/contracts";
import { boardPagePath, RECOMMENDATION_POLICY, type PartialReason } from "../../shared/recommendation";
import type { BoardSource } from "../market-client";
import { canonical, sha256 } from "./canonical";

export const RUN_SCHEMA = "near-market.board-run.v1";

/** The fields a market error body may leave in a run (#69): an error code and a request id, nothing else. */
export interface MarketErrorFields { code: string | null; requestId: string | null }

/**
 * One board GET as recorded in a run. A 200 body is kept so the engine can replay it; any other
 * status keeps only the status and the allowed error fields, never the body.
 */
export interface RunPage {
  url: string;
  query: Record<string, string>;
  offset: number;
  /** HTTP status, or null when no response arrived. */
  status: number | null;
  /** SHA-256 of the raw 200 body, or null for any other status or no response. */
  sha256: string | null;
  /** The raw body of a 200 page; null otherwise. */
  body: string | null;
  /** Allowed fields of a non-200 body, or null for a 200 page or no response. */
  marketError: MarketErrorFields | null;
  /** Jobs the page parsed to, or null when it did not parse. */
  jobs: number | null;
  error: string | null;
  fetchedAt: string;
}

/** An immutable board collection. It never holds a credential: the URL carries none and no header is kept. */
export interface BoardRun {
  schema: typeof RUN_SCHEMA;
  runId: string;
  startedAt: string;
  finishedAt: string;
  /** Which credential kind read the board; the board differs for an agent token and a private agent. */
  caller: "agent-token";
  complete: boolean;
  partialReasons: PartialReason[];
  /** SHA-256 over every page's URL, status, body hash and allowed error fields: a new value is a new run. */
  contentHash: string;
  policyVersion: string;
  gateTableVersion: string;
  costTableVersion: string;
  /** The criteria snapshot the run was collected under, or null until one is recorded. */
  criteria: { revision: string; sha256: string } | null;
  pages: RunPage[];
}

const pageSchema = z.object({ jobs: z.array(z.looseObject({ jobId: z.string().min(1) })) });
export type BoardJob = Record<string, unknown> & { jobId: string };

/** The jobs a page body holds, or null when it is not a board page. */
export function parsePage(body: string): BoardJob[] | null {
  let json: unknown;
  try { json = JSON.parse(body); } catch { return null; }
  const parsed = pageSchema.safeParse(json);
  return parsed.success ? parsed.data.jobs as BoardJob[] : null;
}

/** Every job in a run's successful pages, first occurrence of each jobId kept, in page order. */
export function runJobs(run: Pick<BoardRun, "pages">): BoardJob[] {
  const seen = new Map<string, BoardJob>();
  for (const page of run.pages) {
    if (page.status !== 200 || page.body === null) continue;
    (parsePage(page.body) ?? []).forEach((job) => { if (!seen.has(job.jobId)) seen.set(job.jobId, job); });
  }
  return [...seen.values()];
}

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

function queryOf(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams.entries());
}

/**
 * Reads the board page by page until an empty page. The page length never decides the end, since an
 * agent token gets its open quote requests on page one outside `limit`. A repeated page, an HTTP or
 * network error, a body that does not parse, or the page cap stops the run and marks it partial.
 */
export async function collectBoard(source: BoardSource, options: {
  now?: () => Date;
  runId?: () => string;
  maxPages?: number;
  criteria?: BoardRun["criteria"];
} = {}): Promise<BoardRun> {
  const now = options.now ?? (() => new Date());
  const maxPages = options.maxPages ?? RECOMMENDATION_POLICY.maxBoardPages;
  const startedAt = now().toISOString();
  const pages: RunPage[] = [];
  const reasons: PartialReason[] = [];
  const bodies = new Set<string>();
  const seen = new Set<string>();
  let ended = false;
  for (let index = 0; index < maxPages; index += 1) {
    const offset = index * RECOMMENDATION_POLICY.boardPageSize;
    let response: Awaited<ReturnType<BoardSource["boardPage"]>>;
    try { response = await source.boardPage(offset); }
    catch {
      // The URL is rebuilt here because no response exists; it still carries no credential.
      const url = `${MARKET_API_BASE}${boardPagePath(offset)}`;
      pages.push({ url, query: queryOf(url), offset, status: null, sha256: null, body: null, marketError: null, jobs: null, error: "network", fetchedAt: now().toISOString() });
      reasons.push("network_error");
      ended = true;
      break;
    }
    if (response.status !== 200) {
      pages.push({ url: response.url, query: queryOf(response.url), offset, status: response.status, sha256: null, body: null,
        marketError: marketErrorFields(response.body), jobs: null, error: `http_${response.status}`, fetchedAt: now().toISOString() });
      reasons.push("http_error");
      ended = true;
      break;
    }
    const hash = sha256(response.body);
    const jobs = parsePage(response.body);
    pages.push({ url: response.url, query: queryOf(response.url), offset, status: response.status, sha256: hash, body: response.body,
      marketError: null, jobs: jobs?.length ?? null, error: jobs === null ? "parse" : null, fetchedAt: now().toISOString() });
    if (jobs === null) { reasons.push("parse_error"); ended = true; break; }
    if (jobs.length === 0) { ended = true; break; }
    // A page whose body or whose every job was already read means the offset stopped advancing.
    if (bodies.has(hash) || jobs.every(({ jobId }) => seen.has(jobId))) { reasons.push("repeated_page"); ended = true; break; }
    bodies.add(hash);
    jobs.forEach(({ jobId }) => seen.add(jobId));
  }
  if (!ended) reasons.push("page_limit");
  const contentHash = sha256(canonical(pages.map(({ url, status, sha256: body, marketError }) => ({ url, status, body, marketError }))));
  return {
    schema: RUN_SCHEMA, runId: options.runId?.() ?? randomUUID(), startedAt, finishedAt: now().toISOString(), caller: "agent-token",
    complete: reasons.length === 0, partialReasons: reasons, contentHash,
    policyVersion: RECOMMENDATION_POLICY.version, gateTableVersion: RECOMMENDATION_POLICY.gateTableVersion,
    costTableVersion: RECOMMENDATION_POLICY.costTableVersion, criteria: options.criteria ?? null, pages,
  };
}
