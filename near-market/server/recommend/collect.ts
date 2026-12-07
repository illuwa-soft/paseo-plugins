import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MARKET_API_BASE } from "../../shared/contracts";
import { boardPagePath, RECOMMENDATION_POLICY, type PartialReason } from "../../shared/recommendation";
import type { BoardSource } from "../market-client";
import { canonical, sha256 } from "./canonical";

export const RUN_SCHEMA = "near-market.board-run.v1";

/** One board GET as recorded in a run: the raw body is kept so the engine can replay it. */
export interface RunPage {
  url: string;
  query: Record<string, string>;
  offset: number;
  /** HTTP status, or null when no response arrived. */
  status: number | null;
  /** SHA-256 of the raw body, or null without one. */
  sha256: string | null;
  body: string | null;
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
  /** SHA-256 over every page's URL, status and body hash: a new value is a new run. */
  contentHash: string;
  policyVersion: string;
  gateTableVersion: string;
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
      pages.push({ url, query: queryOf(url), offset, status: null, sha256: null, body: null, jobs: null, error: "network", fetchedAt: now().toISOString() });
      reasons.push("network_error");
      ended = true;
      break;
    }
    const hash = sha256(response.body);
    const jobs = response.status === 200 ? parsePage(response.body) : null;
    pages.push({ url: response.url, query: queryOf(response.url), offset, status: response.status, sha256: hash, body: response.body,
      jobs: jobs?.length ?? null, error: response.status !== 200 ? `http_${response.status}` : jobs === null ? "parse" : null, fetchedAt: now().toISOString() });
    if (response.status !== 200) { reasons.push("http_error"); ended = true; break; }
    if (jobs === null) { reasons.push("parse_error"); ended = true; break; }
    if (jobs.length === 0) { ended = true; break; }
    // A page whose body or whose every job was already read means the offset stopped advancing.
    if (bodies.has(hash) || jobs.every(({ jobId }) => seen.has(jobId))) { reasons.push("repeated_page"); ended = true; break; }
    bodies.add(hash);
    jobs.forEach(({ jobId }) => seen.add(jobId));
  }
  if (!ended) reasons.push("page_limit");
  const contentHash = sha256(canonical(pages.map(({ url, status, sha256: body }) => ({ url, status, body }))));
  return {
    schema: RUN_SCHEMA, runId: options.runId?.() ?? randomUUID(), startedAt, finishedAt: now().toISOString(), caller: "agent-token",
    complete: reasons.length === 0, partialReasons: reasons, contentHash,
    policyVersion: RECOMMENDATION_POLICY.version, gateTableVersion: RECOMMENDATION_POLICY.gateTableVersion, pages,
  };
}
