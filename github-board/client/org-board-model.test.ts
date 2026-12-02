import { describe, expect, it } from "vitest";

import type { BoardItem } from "../shared/board";
import type { OrgBoardResult } from "../shared/org-board";
import type { OrgBoardSettings } from "../shared/settings";
import {
  deriveOrgBoardView,
  linkedPullRequestBadge,
  REST_COLUMN_NAME,
} from "./org-board-model";

function item(id: string, repository: string, updatedAt: string, author = "alice"): BoardItem {
  return {
    id,
    number: Number(id.replace(/\D/g, "")),
    title: id,
    url: `https://github.com/${repository}/issues/1`,
    repository,
    updatedAt,
    commentsCount: 0,
    labels: ["ready-for-agent"],
    author,
    detail: null,
    linkedIssues: [],
    linkedPullRequests: [],
    checks: null,
    branch: null,
  };
}

function ok(items: BoardItem[]): OrgBoardResult {
  return {
    items,
    issueCount: items.length,
    received: items.length,
    status: "ok",
    error: null,
    fetchedAt: 0,
  };
}

const settings: OrgBoardSettings = {
  orgs: [
    { login: "org-a", columnLabels: [] },
    { login: "org-b", columnLabels: [] },
  ],
  hiddenRepositories: [],
};

describe("deriveOrgBoardView", () => {
  it("puts every issue in the rest column when no labels are configured", () => {
    const results = new Map([
      [
        "org-a",
        ok([
          item("I1", "org-a/repo-1", "2026-12-01T00:00:00Z"),
          // Someone else's issue with nobody assigned is on the board too.
          item("I2", "org-a/repo-2", "2026-12-03T00:00:00Z", "bob"),
        ]),
      ],
      ["org-b", ok([item("I3", "org-b/repo-1", "2026-12-02T00:00:00Z")])],
    ]);
    const view = deriveOrgBoardView({ settings, results, selectedOrg: null });
    expect(view.columns).toHaveLength(1);
    expect(view.columns[0]?.name).toBe(REST_COLUMN_NAME);
    expect(view.columns[0]?.count).toBe(3);
    expect(view.columns[0]?.items.map((entry) => entry.id)).toEqual(["I2", "I3", "I1"]);
    expect(view.errors).toEqual([]);
  });

  it("shows only the selected organisation", () => {
    const results = new Map([
      ["org-a", ok([item("I1", "org-a/repo-1", "2026-12-01T00:00:00Z")])],
      ["org-b", ok([item("I3", "org-b/repo-1", "2026-12-02T00:00:00Z")])],
    ]);
    const view = deriveOrgBoardView({ settings, results, selectedOrg: "org-b" });
    expect(view.columns[0]?.items.map((entry) => entry.id)).toEqual(["I3"]);
  });

  it("lists an organisation that failed, and ignores one not registered", () => {
    const results = new Map<string, OrgBoardResult>([
      [
        "org-b",
        {
          items: [],
          issueCount: 0,
          received: 0,
          status: "error",
          error: "조직 'org-b'을(를) 찾을 수 없거나 접근 권한이 없습니다.",
          fetchedAt: 0,
        },
      ],
      ["org-z", ok([item("I9", "org-z/repo-1", "2026-12-02T00:00:00Z")])],
    ]);
    const view = deriveOrgBoardView({ settings, results, selectedOrg: null });
    expect(view.errors).toEqual([
      { org: "org-b", message: "조직 'org-b'을(를) 찾을 수 없거나 접근 권한이 없습니다." },
    ]);
    expect(view.columns[0]?.count).toBe(0);
  });
});

describe("linkedPullRequestBadge", () => {
  it("says an open pull request is open, in the success tone", () => {
    expect(
      linkedPullRequestBadge({ number: 7, url: "https://github.com/org-a/repo-1/pull/7", state: "OPEN" }),
    ).toEqual({ text: "PR #7 열림", tone: "open" });
  });

  it("says a merged pull request is merged, in the muted tone", () => {
    expect(
      linkedPullRequestBadge({ number: 5, url: "https://github.com/org-a/repo-1/pull/5", state: "MERGED" }),
    ).toEqual({ text: "PR #5 머지됨", tone: "merged" });
  });
});
