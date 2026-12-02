import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { BoardItem, LinkedPullRequest } from "../shared/board";
import { normalizeOrgLogin, type OrgBoardResult } from "../shared/org-board";
import { type GhSearchNode, toItem } from "./board";

const execFileAsync = promisify(execFile);

/** Ten full pages of issues with their labels stay well under this. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** GitHub search pages through at most this many results, whatever it counts. */
export const SEARCH_RESULT_LIMIT = 1000;

const PAGE_SIZE = 100;

/** Pull requests asked of each issue; a card has room for a few badges at most. */
const LINKED_PULL_REQUESTS = 10;

/** How long an `ok` answer is reused before `org-board.load` asks GitHub again. */
export const ORG_BOARD_TTL_MS = 5 * 60 * 1000;

/**
 * One page of an organisation's open issues. `organization(login:)` rides
 * along because search alone answers a login that does not exist with exit 0
 * and zero results; the lookup turns that into a `NOT_FOUND` error and exit 1.
 */
export const ORG_ISSUES_QUERY = `query($org: String!, $q: String!, $cursor: String) {
  organization(login: $org) { id }
  search(type: ISSUE, query: $q, first: ${PAGE_SIZE}, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on Issue {
        id
        number
        title
        url
        updatedAt
        author { login }
        comments { totalCount }
        labels(first: 50) { nodes { name } }
        repository { nameWithOwner }
        closedByPullRequestsReferences(first: ${LINKED_PULL_REQUESTS}) {
          nodes { number url state }
        }
      }
    }
  }
}`;

export function orgIssuesSearch(org: string): string {
  return `org:${org} is:issue state:open archived:false sort:updated-desc`;
}

/**
 * Runs `gh` and answers its stdout. A failure rejects with what `execFile`
 * rejects with — `code`, `stdout` and `stderr` intact — because telling a
 * missing organisation from any other failure needs the `errors[]` gh printed.
 */
export type GhRunner = (args: readonly string[]) => Promise<string>;

const runGh: GhRunner = async function runGh(args) {
  const { stdout } = await execFileAsync("gh", [...args], { maxBuffer: MAX_OUTPUT_BYTES });
  return stdout;
};

interface SearchPage {
  issueCount: number;
  hasNextPage: boolean;
  endCursor: string | null;
  nodes: unknown[];
}

function readPage(raw: string): SearchPage {
  const parsed: unknown = JSON.parse(raw);
  const search = (parsed as { data?: { search?: Record<string, unknown> } }).data?.search;
  if (search === undefined || search === null) {
    throw new Error("GitHub answered the organisation search without a search result.");
  }
  const pageInfo = (search.pageInfo ?? {}) as { hasNextPage?: unknown; endCursor?: unknown };
  return {
    issueCount: typeof search.issueCount === "number" ? search.issueCount : 0,
    hasNextPage: pageInfo.hasNextPage === true,
    endCursor: typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null,
    nodes: Array.isArray(search.nodes) ? search.nodes : [],
  };
}

/**
 * The badges for one issue node. GitHub's default already leaves out a pull
 * request closed without merging; anything that is still not `OPEN` or
 * `MERGED` is dropped here rather than drawn as a state the card cannot name.
 */
export function toLinkedPullRequests(node: unknown): LinkedPullRequest[] {
  const nodes = (node as { closedByPullRequestsReferences?: { nodes?: unknown } })
    .closedByPullRequestsReferences?.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.flatMap((entry): LinkedPullRequest[] => {
    const { number, url, state } = (entry ?? {}) as Record<string, unknown>;
    if (typeof number !== "number" || typeof url !== "string") return [];
    if (state !== "OPEN" && state !== "MERGED") return [];
    return [{ number, url, state }];
  });
}

/**
 * Folds the raw `gh api graphql` answers for one organisation, in page order,
 * into its result. The first page's `issueCount` is the one judged against:
 * later pages may count an issue opened meanwhile, which is not a gap.
 */
export function toOrgBoardResult(pages: readonly string[], fetchedAt: number): OrgBoardResult {
  const read = pages.map(readPage);
  const issueCount = read[0]?.issueCount ?? 0;
  const seen = new Set<string>();
  const items: BoardItem[] = [];
  for (const page of read) {
    for (const node of page.nodes) {
      // An empty object is a search hit the `... on Issue` fragment did not
      // match; it carries nothing to draw.
      if (typeof node !== "object" || node === null) continue;
      const id = (node as { id?: unknown }).id;
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      items.push({
        ...toItem(node as GhSearchNode, null),
        linkedPullRequests: toLinkedPullRequests(node),
      });
    }
  }
  const received = items.length;
  const status =
    issueCount > SEARCH_RESULT_LIMIT ? "capped" : received < issueCount ? "partial" : "ok";
  return { items, issueCount, received, status, error: null, fetchedAt };
}

function field(error: unknown, key: "code" | "stdout" | "stderr"): unknown {
  return typeof error === "object" && error !== null && key in error
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Whether gh's `errors[]` says the organisation itself is missing. Only a
 * `NOT_FOUND` on the `organization` lookup counts: one anywhere else in the
 * document is some other failure and is passed through as such.
 */
function hasMissingOrganisation(stdout: unknown): boolean {
  if (typeof stdout !== "string" || stdout.trim() === "") return false;
  try {
    const errors = (JSON.parse(stdout) as { errors?: unknown }).errors;
    return (
      Array.isArray(errors) &&
      errors.some((entry) => {
        const { type, path } = (entry ?? {}) as { type?: unknown; path?: unknown };
        return type === "NOT_FOUND" && Array.isArray(path) && path[0] === "organization";
      })
    );
  } catch {
    return false;
  }
}

/**
 * The sentence an `error` result carries: a missing organisation, a missing or
 * signed-out `gh`, and anything else, which is passed through as gh said it.
 * The partial stdout of a failed call is read for its `errors[]` only, never
 * shown as data.
 */
export function describeOrgFailure(org: string, error: unknown): string {
  if (field(error, "code") === "ENOENT") {
    return "GitHub CLI(gh)가 설치되어 있지 않거나 데몬의 PATH에 없습니다.";
  }
  if (hasMissingOrganisation(field(error, "stdout"))) {
    return `조직 '${org}'을(를) 찾을 수 없거나 접근 권한이 없습니다.`;
  }
  const stderr = String(field(error, "stderr") ?? "").trim();
  if (stderr.includes("gh auth login") || stderr.toLowerCase().includes("authentication")) {
    return "GitHub CLI 인증이 필요합니다. 데몬 머신에서 `gh auth login`을 실행하세요.";
  }
  if (stderr !== "") return stderr;
  return error instanceof Error ? error.message : String(error);
}

function errorResult(error: string, fetchedAt: number): OrgBoardResult {
  return { items: [], issueCount: 0, received: 0, status: "error", error, fetchedAt };
}

/**
 * Pages through one organisation's open issues, up to the search limit. A
 * failure on the first page is the organisation's error; a failure further on
 * keeps the pages already received, which then count as `partial`.
 */
export async function fetchOrgBoard(
  org: string,
  run: GhRunner = runGh,
  now: () => number = Date.now,
): Promise<OrgBoardResult> {
  const pages: string[] = [];
  let cursor: string | null = null;
  for (let index = 0; index < SEARCH_RESULT_LIMIT / PAGE_SIZE; index += 1) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${ORG_ISSUES_QUERY}`,
      "-f",
      `org=${org}`,
      "-f",
      `q=${orgIssuesSearch(org)}`,
    ];
    if (cursor !== null) args.push("-f", `cursor=${cursor}`);
    let raw: string;
    let page: SearchPage;
    try {
      raw = await run(args);
      page = readPage(raw);
    } catch (error) {
      if (pages.length === 0) return errorResult(describeOrgFailure(org, error), now());
      break;
    }
    pages.push(raw);
    if (!page.hasNextPage || page.endCursor === null) break;
    cursor = page.endCursor;
  }
  return toOrgBoardResult(pages, now());
}

export interface OrgBoardLoaderOptions {
  fetch: (org: string) => Promise<OrgBoardResult>;
  now: () => number;
  ttlMs: number;
}

/**
 * The handler behind `org-board.load`, with a cache per organisation keyed by
 * the normalised login. Only `ok` answers are kept: a capped, partial or failed
 * one is worth asking again next time rather than serving for five minutes.
 */
export function createOrgBoardLoader({ fetch, now, ttlMs }: OrgBoardLoaderOptions) {
  const cache = new Map<string, { result: OrgBoardResult; storedAt: number }>();
  return async function loadOrgBoard({
    org,
    force,
  }: {
    org: string;
    force: boolean;
  }): Promise<OrgBoardResult> {
    const login = normalizeOrgLogin(org);
    if (login === "") return errorResult("조직 login을 입력하세요.", now());
    const cached = cache.get(login);
    if (!force && cached !== undefined && now() - cached.storedAt < ttlMs) return cached.result;
    const result = await fetch(login);
    if (result.status === "ok") cache.set(login, { result, storedAt: now() });
    return result;
  };
}

export const loadOrgBoardHandler = createOrgBoardLoader({
  fetch: (org) => fetchOrgBoard(org),
  now: Date.now,
  ttlMs: ORG_BOARD_TTL_MS,
});
