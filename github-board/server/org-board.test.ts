/**
 * Based on illuwa-soft responses of 2026-12-03, values changed. The pages keep the shape
 * `gh api graphql` printed for `ORG_ISSUES_QUERY` — `organization`, `search`
 * with `issueCount`, `pageInfo` and `nodes`, and for a missing organisation the
 * `errors[]` entry of type `NOT_FOUND` with exit 1 — while logins, repositories
 * and titles are made up. Nothing in this file runs `gh`.
 */
import { describe, expect, it } from "vitest";

import type { OrgBoardResult } from "../shared/org-board";
import {
  createOrgBoardLoader,
  describeOrgFailure,
  fetchOrgBoard,
  type GhRunner,
  toOrgBoardResult,
} from "./org-board";

function issue(id: string, number: number, labels: string[] = [], author = "alice") {
  return {
    id,
    number,
    title: `Issue ${number}`,
    url: `https://github.com/org-a/repo-1/issues/${number}`,
    updatedAt: "2026-12-02T16:05:18Z",
    author: { login: author },
    comments: { totalCount: 2 },
    labels: { nodes: labels.map((name) => ({ name })) },
    repository: { nameWithOwner: "org-a/repo-1" },
  };
}

function page(
  issueCount: number,
  nodes: unknown[],
  endCursor: string | null,
  hasNextPage = endCursor !== null,
): string {
  return JSON.stringify({
    data: {
      organization: { id: "O_kgDOAAAAAA" },
      search: { issueCount, pageInfo: { hasNextPage, endCursor }, nodes },
    },
  });
}

/** What execFile rejects with when gh exits 1 on a missing organisation. */
function notFoundFailure(org: string) {
  return Object.assign(new Error("Command failed: gh api graphql"), {
    code: 1,
    stdout: JSON.stringify({
      data: {
        organization: null,
        search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["organization"],
          locations: [{ line: 1, column: 48 }],
          message: `Could not resolve to an Organization with the login of '${org}'.`,
        },
      ],
    }),
    stderr: `gh: Could not resolve to an Organization with the login of '${org}'.\n`,
  });
}

describe("toOrgBoardResult", () => {
  it("joins pages, drops repeated ids and calls a complete answer ok", () => {
    const result = toOrgBoardResult(
      [
        page(3, [issue("I_1", 1, ["ready-for-agent"]), issue("I_2", 2)], "Y3Vyc29yOjI="),
        page(3, [issue("I_2", 2), issue("I_3", 3, [], "bob")], null),
      ],
      1_000,
    );
    expect(result.status).toBe("ok");
    expect(result.error).toBeNull();
    expect(result.issueCount).toBe(3);
    expect(result.received).toBe(3);
    expect(result.fetchedAt).toBe(1_000);
    expect(result.items.map((item) => item.number)).toEqual([1, 2, 3]);
    expect(result.items[0]).toMatchObject({
      id: "I_1",
      repository: "org-a/repo-1",
      labels: ["ready-for-agent"],
      author: "alice",
      commentsCount: 2,
    });
    expect(result.items[2]?.author).toBe("bob");
  });

  it("is partial when fewer distinct issues arrived than GitHub counted", () => {
    const result = toOrgBoardResult([page(5, [issue("I_1", 1), issue("I_2", 2)], null)], 0);
    expect(result.status).toBe("partial");
    expect(result.received).toBe(2);
  });

  it("is capped past the search limit, whatever arrived", () => {
    const result = toOrgBoardResult([page(1_234, [issue("I_1", 1)], null)], 0);
    expect(result.status).toBe("capped");
    expect(result.issueCount).toBe(1_234);
  });

  it("keeps an issue with open and merged pull requests and only attaches them", () => {
    const linked = {
      ...issue("I_1", 1, ["ready-for-agent"]),
      closedByPullRequestsReferences: {
        nodes: [
          { number: 7, url: "https://github.com/org-a/repo-1/pull/7", state: "OPEN" },
          { number: 5, url: "https://github.com/org-a/repo-1/pull/5", state: "MERGED" },
        ],
      },
    };
    const plain = { ...issue("I_2", 2), closedByPullRequestsReferences: { nodes: [] } };
    const result = toOrgBoardResult([page(2, [linked, plain], null)], 0);
    expect(result.status).toBe("ok");
    expect(result.received).toBe(2);
    expect(result.items.map((item) => item.number)).toEqual([1, 2]);
    expect(result.items[0]).toMatchObject({
      id: "I_1",
      labels: ["ready-for-agent"],
      linkedIssues: [],
      linkedPullRequests: [
        { number: 7, url: "https://github.com/org-a/repo-1/pull/7", state: "OPEN" },
        { number: 5, url: "https://github.com/org-a/repo-1/pull/5", state: "MERGED" },
      ],
    });
    expect(result.items[1]?.linkedPullRequests).toEqual([]);
  });

  it("draws no badge for a pull request state it cannot name", () => {
    const linked = {
      ...issue("I_1", 1),
      closedByPullRequestsReferences: {
        nodes: [{ number: 9, url: "https://github.com/org-a/repo-1/pull/9", state: "CLOSED" }],
      },
    };
    const result = toOrgBoardResult([page(1, [linked], null)], 0);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.linkedPullRequests).toEqual([]);
  });

  it("skips hits the Issue fragment did not match", () => {
    const result = toOrgBoardResult([page(1, [{}, issue("I_1", 1)], null)], 0);
    expect(result.items.map((item) => item.id)).toEqual(["I_1"]);
  });
});

describe("fetchOrgBoard", () => {
  it("follows the cursor and passes it on the next call", async () => {
    const calls: (readonly string[])[] = [];
    const run: GhRunner = async function run(args) {
      calls.push(args);
      return calls.length === 1
        ? page(2, [issue("I_1", 1)], "Y3Vyc29yOjE=")
        : page(2, [issue("I_2", 2)], null);
    };
    const result = await fetchOrgBoard("org-a", run, () => 7);
    expect(result.status).toBe("ok");
    expect(result.received).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("q=org:org-a is:issue state:open archived:false sort:updated-desc");
    expect(calls[0]).toContain("org=org-a");
    expect(calls[0]?.some((arg) => arg.startsWith("cursor="))).toBe(false);
    expect(calls[1]).toContain("cursor=Y3Vyc29yOjE=");
  });

  it("turns a missing organisation into an error a person can read", async () => {
    const run: GhRunner = async function run() {
      throw notFoundFailure("org-missing");
    };
    const result = await fetchOrgBoard("org-missing", run, () => 9);
    expect(result).toEqual({
      items: [],
      issueCount: 0,
      received: 0,
      status: "error",
      error: "조직 'org-missing'을(를) 찾을 수 없거나 접근 권한이 없습니다.",
      fetchedAt: 9,
    });
  });

  it("keeps the pages received when a later page fails", async () => {
    let call = 0;
    const run: GhRunner = async function run() {
      call += 1;
      if (call === 1) return page(150, [issue("I_1", 1)], "Y3Vyc29yOjE=");
      throw Object.assign(new Error("Command failed"), { code: 1, stderr: "HTTP 502" });
    };
    const result = await fetchOrgBoard("org-a", run, () => 0);
    expect(result.status).toBe("partial");
    expect(result.received).toBe(1);
  });
});

describe("describeOrgFailure", () => {
  it("names a signed-out gh", () => {
    const error = Object.assign(new Error("Command failed"), {
      code: 4,
      stdout: "",
      stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
    });
    expect(describeOrgFailure("org-a", error)).toContain("gh auth login");
  });

  it("names a missing gh", () => {
    const error = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    expect(describeOrgFailure("org-a", error)).toContain("설치");
  });

  it("does not call a NOT_FOUND outside the organisation lookup a missing organisation", () => {
    const error = Object.assign(new Error("Command failed"), {
      code: 1,
      stdout: JSON.stringify({
        data: { organization: { id: "O_kgDOAAAAAA" }, search: null },
        errors: [{ type: "NOT_FOUND", path: ["search"], message: "Not found." }],
      }),
      stderr: "gh: Not found.",
    });
    expect(describeOrgFailure("org-a", error)).toBe("gh: Not found.");
  });

  it("passes any other failure through as gh said it", () => {
    const error = Object.assign(new Error("Command failed"), {
      code: 1,
      stdout: "",
      stderr: "HTTP 502: Bad Gateway",
    });
    expect(describeOrgFailure("org-a", error)).toBe("HTTP 502: Bad Gateway");
  });
});

describe("createOrgBoardLoader", () => {
  function result(status: OrgBoardResult["status"], fetchedAt = 0): OrgBoardResult {
    return { items: [], issueCount: 0, received: 0, status, error: null, fetchedAt };
  }

  function setup(answers: OrgBoardResult[]) {
    const clock = { now: 0 };
    const fetched: string[] = [];
    const load = createOrgBoardLoader({
      fetch: async function fetch(org) {
        fetched.push(org);
        return answers[Math.min(fetched.length - 1, answers.length - 1)] as OrgBoardResult;
      },
      now: () => clock.now,
      ttlMs: 300_000,
    });
    return { clock, fetched, load };
  }

  it("reuses an ok answer until the TTL runs out, under any spelling", async () => {
    const { clock, fetched, load } = setup([result("ok", 1), result("ok", 2)]);
    expect((await load({ org: "@Org-A", force: false })).fetchedAt).toBe(1);
    clock.now = 299_999;
    expect((await load({ org: "org-a", force: false })).fetchedAt).toBe(1);
    expect(fetched).toEqual(["org-a"]);
    clock.now = 300_000;
    expect((await load({ org: "org-a", force: false })).fetchedAt).toBe(2);
    expect(fetched).toEqual(["org-a", "org-a"]);
  });

  it("asks again when forced", async () => {
    const { fetched, load } = setup([result("ok", 1), result("ok", 2)]);
    await load({ org: "org-a", force: false });
    expect((await load({ org: "org-a", force: true })).fetchedAt).toBe(2);
    expect(fetched).toHaveLength(2);
  });

  it("never keeps an answer that is not ok", async () => {
    const { fetched, load } = setup([result("error"), result("partial"), result("ok")]);
    await load({ org: "org-a", force: false });
    await load({ org: "org-a", force: false });
    await load({ org: "org-a", force: false });
    expect(fetched).toHaveLength(3);
  });

  it("keeps each organisation apart", async () => {
    const { fetched, load } = setup([result("ok")]);
    await load({ org: "org-a", force: false });
    await load({ org: "org-b", force: false });
    await load({ org: "org-a", force: false });
    expect(fetched).toEqual(["org-a", "org-b"]);
  });

  it("refuses a blank login without asking GitHub", async () => {
    const { fetched, load } = setup([result("ok")]);
    const answer = await load({ org: " @ ", force: false });
    expect(answer.status).toBe("error");
    expect(fetched).toEqual([]);
  });
});
