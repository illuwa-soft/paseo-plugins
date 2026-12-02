import { describe, expect, it } from "vitest";

import type { BoardItem } from "../shared/board";
import type { OrgBoardResult } from "../shared/org-board";
import type { OrgBoardSettings } from "../shared/settings";
import {
  addColumnLabel,
  deriveOrgBoardView,
  moveColumnLabel,
  removeColumnLabel,
  REST_COLUMN_NAME,
  suggestColumnLabels,
} from "./org-board-model";

function item(
  id: string,
  repository: string,
  updatedAt: string,
  author = "alice",
  labels: string[] = ["ready-for-agent"],
): BoardItem {
  return {
    id,
    number: Number(id.replace(/\D/g, "")),
    title: id,
    url: `https://github.com/${repository}/issues/1`,
    repository,
    updatedAt,
    commentsCount: 0,
    labels,
    author,
    detail: null,
    linkedIssues: [],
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

describe("deriveOrgBoardView with column labels", () => {
  const labelled: OrgBoardSettings = {
    orgs: [{ login: "org-a", columnLabels: ["ready-for-human", "Ready-For-Agent"] }],
    hiddenRepositories: [],
  };

  function names(view: ReturnType<typeof deriveOrgBoardView>) {
    return view.columns.map((column) => [column.name, column.items.map((entry) => entry.id)]);
  }

  it("puts an issue with several column labels only in the first configured one", () => {
    const results = new Map([
      [
        "org-a",
        ok([
          item("I1", "org-a/r", "2026-12-01T00:00:00Z", "alice", ["ready-for-agent", "ready-for-human"]),
          item("I2", "org-a/r", "2026-12-02T00:00:00Z", "alice", ["ready-for-agent"]),
        ]),
      ],
    ]);
    const view = deriveOrgBoardView({ settings: labelled, results, selectedOrg: null });
    expect(names(view)).toEqual([
      ["ready-for-human", ["I1"]],
      ["Ready-For-Agent", ["I2"]],
      [REST_COLUMN_NAME, []],
    ]);
    expect(view.columns.map((column) => column.count)).toEqual([1, 1, 0]);
  });

  it("matches labels that differ only in case, and keeps the configured spelling", () => {
    const results = new Map([
      ["org-a", ok([item("I1", "org-a/r", "2026-12-01T00:00:00Z", "alice", ["READY-for-human"])])],
    ]);
    const view = deriveOrgBoardView({ settings: labelled, results, selectedOrg: null });
    expect(names(view)[0]).toEqual(["ready-for-human", ["I1"]]);
  });

  it("leaves an issue with no column label in the rest column, which comes last", () => {
    const results = new Map([
      [
        "org-a",
        ok([
          item("I1", "org-a/r", "2026-12-01T00:00:00Z", "alice", ["bug"]),
          item("I2", "org-a/r", "2026-12-02T00:00:00Z", "alice", []),
        ]),
      ],
    ]);
    const view = deriveOrgBoardView({ settings: labelled, results, selectedOrg: null });
    expect(names(view)).toEqual([
      ["ready-for-human", []],
      ["Ready-For-Agent", []],
      [REST_COLUMN_NAME, ["I2", "I1"]],
    ]);
  });

  it("follows a new order without fetching again", () => {
    const results = new Map([
      [
        "org-a",
        ok([item("I1", "org-a/r", "2026-12-01T00:00:00Z", "alice", ["ready-for-agent", "ready-for-human"])]),
      ],
    ]);
    const reordered: OrgBoardSettings = {
      ...labelled,
      orgs: [{ login: "org-a", columnLabels: moveColumnLabel(labelled.orgs[0]?.columnLabels ?? [], 1, -1) }],
    };
    const view = deriveOrgBoardView({ settings: reordered, results, selectedOrg: null });
    expect(names(view)).toEqual([
      ["Ready-For-Agent", ["I1"]],
      ["ready-for-human", []],
      [REST_COLUMN_NAME, []],
    ]);
  });
});

describe("column label editing", () => {
  it("adds a label as typed, and refuses one that differs only in case", () => {
    expect(addColumnLabel(["bug"], "  Ready-For-Agent ")).toEqual(["bug", "Ready-For-Agent"]);
    expect(addColumnLabel(["bug"], "BUG")).toBeNull();
    expect(addColumnLabel(["bug"], "   ")).toBeNull();
  });

  it("moves a label up or down, and leaves the ends alone", () => {
    expect(moveColumnLabel(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveColumnLabel(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveColumnLabel(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moveColumnLabel(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
  });

  it("removes a label", () => {
    expect(removeColumnLabel(["a", "b", "c"], 1)).toEqual(["a", "c"]);
  });

  it("suggests unused labels once per case-insensitive name, in the commonest spelling", () => {
    const items = [
      item("I1", "org-a/r", "2026-12-01T00:00:00Z", "alice", ["Bug", "ready-for-agent"]),
      item("I2", "org-a/r", "2026-12-01T00:00:00Z", "alice", ["bug"]),
      item("I3", "org-a/r", "2026-12-01T00:00:00Z", "alice", ["bug", "docs"]),
    ];
    expect(suggestColumnLabels(items, ["READY-FOR-AGENT"])).toEqual([
      { label: "bug", count: 3 },
      { label: "docs", count: 1 },
    ]);
  });
});
