import type { BoardItem, LinkedPullRequest } from "../shared/board";
import type { OrgBoardResult } from "../shared/org-board";
import type { OrgBoardSettings } from "../shared/settings";

/** The catch-all column every board ends with. */
export const REST_COLUMN_NAME = "나머지 이슈";

export interface LinkedPullRequestBadge {
  text: string;
  /** `open` is drawn in `statusSuccess`, `merged` in `foregroundMuted`. */
  tone: "open" | "merged";
}

/** What a card's badge says about one pull request that closes its issue. */
export function linkedPullRequestBadge(pr: LinkedPullRequest): LinkedPullRequestBadge {
  return pr.state === "OPEN"
    ? { text: `PR #${pr.number} 열림`, tone: "open" }
    : { text: `PR #${pr.number} 머지됨`, tone: "merged" };
}

export interface OrgBoardColumnView {
  name: string;
  count: number;
  items: BoardItem[];
}

export interface OrgBoardErrorView {
  org: string;
  message: string;
}

export interface OrgBoardView {
  columns: OrgBoardColumnView[];
  /** Organisations whose last answer was an error, in settings order. */
  errors: OrgBoardErrorView[];
}

export interface OrgBoardViewInput {
  settings: OrgBoardSettings;
  /** Each organisation's latest answer, keyed by normalised login. */
  results: ReadonlyMap<string, OrgBoardResult>;
  /** One organisation's login, or null for every registered organisation. */
  selectedOrg: string | null;
}

/**
 * What the organisation board draws, from the settings and the answers so
 * far. With no column labels configured anywhere, every open issue of the
 * visible organisations lands in the one rest column, most recently
 * updated first. Pure: no React, no `gh`.
 */
export function deriveOrgBoardView({
  settings,
  results,
  selectedOrg,
}: OrgBoardViewInput): OrgBoardView {
  const visible = settings.orgs
    .map((org) => org.login)
    .filter((login) => selectedOrg === null || login === selectedOrg);
  const items: BoardItem[] = [];
  const errors: OrgBoardErrorView[] = [];
  const seen = new Set<string>();
  visible.forEach((login) => {
    const result = results.get(login);
    if (result === undefined) return;
    if (result.status === "error") {
      errors.push({ org: login, message: result.error ?? "알 수 없는 오류" });
    }
    result.items.forEach((item) => {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      items.push(item);
    });
  });
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { columns: [{ name: REST_COLUMN_NAME, count: items.length, items }], errors };
}
