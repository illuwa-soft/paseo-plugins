import { expect, it } from "vitest";
import { fakeMarket, job, TOKEN } from "../fixtures/fake-market";
import { MarketClient } from "../market-client";
import { collectBoard, runJobs } from "./collect";

const page = (from: number, count: number, extra: Record<string, unknown>[] = []) =>
  ({ body: { jobs: [...extra, ...Array.from({ length: count }, (_, n) => job(from + n))] } });
const clock = () => { let tick = 0; return () => new Date(Date.UTC(2026, 11, 7, 0, 0, tick++)); };

it("reads every page until an empty one, ignoring a first page longer than limit, and dedupes by jobId", async () => {
  // Page one carries the agent's own quote request outside limit, so it holds 101 jobs.
  const quote = job(9000, { invitedAgentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", quoteState: "waiting" });
  const market = fakeMarket([page(0, 100, [quote]), page(99, 51), { body: { jobs: [] } }]);
  const run = await collectBoard(new MarketClient(TOKEN, market.request), { now: clock(), runId: () => "run-1" });
  expect(market.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
    "GET https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=0",
    "GET https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=100",
    "GET https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=200",
  ]);
  expect(market.posts()).toBe(0);
  expect(run.complete).toBe(true);
  expect(run.partialReasons).toEqual([]);
  expect(run.pages.map(({ status, jobs, query }) => [status, jobs, query.offset])).toEqual([[200, 101, "0"], [200, 51, "100"], [200, 0, "200"]]);
  // Job 99 appears on both pages; 0..149 plus the quote is 151 distinct jobs.
  expect(runJobs(run)).toHaveLength(151);
  expect(new Set(runJobs(run).map(({ jobId }) => jobId)).size).toBe(151);
});

it("marks a repeated page partial and stops", async () => {
  const market = fakeMarket([page(0, 100), page(0, 100)]);
  const run = await collectBoard(new MarketClient(TOKEN, market.request));
  expect(run.complete).toBe(false);
  expect(run.partialReasons).toEqual(["repeated_page"]);
  expect(market.calls).toHaveLength(2);
  expect(runJobs(run)).toHaveLength(100);
});

it("marks an HTTP error, a network error and an unparseable page partial, keeping the pages read before", async () => {
  const http = await collectBoard(new MarketClient(TOKEN, fakeMarket([page(0, 100), { status: 503, body: "busy" }]).request));
  expect([http.complete, http.partialReasons, http.pages.map(({ status, error }) => [status, error])])
    .toEqual([false, ["http_error"], [[200, null], [503, "http_503"]]]);
  expect(runJobs(http)).toHaveLength(100);
  const network = await collectBoard(new MarketClient(TOKEN, fakeMarket([page(0, 100), new TypeError("fetch failed")]).request));
  expect([network.partialReasons, network.pages[1]?.status, network.pages[1]?.url])
    .toEqual([["network_error"], null, "https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=100"]);
  // A non-200 body keeps only its error code and request id; free text and other fields are dropped.
  const denied = await collectBoard(new MarketClient(TOKEN, fakeMarket([{ status: 403,
    body: { error: { code: "forbidden", requestId: "req-1", message: "token aat_secret is not allowed" }, detail: "raw" } }]).request));
  expect(denied.pages[0]).toMatchObject({ status: 403, body: null, sha256: null, marketError: { code: "forbidden", requestId: "req-1" } });
  expect(JSON.stringify(denied)).not.toMatch(/aat_secret|not allowed|raw/);
  const plain = await collectBoard(new MarketClient(TOKEN, fakeMarket([{ status: 502, body: "upstream says: something long" }]).request));
  expect(plain.pages[0]?.marketError).toEqual({ code: null, requestId: null });
  const parse = await collectBoard(new MarketClient(TOKEN, fakeMarket([{ body: "<html>" }]).request));
  expect(parse.partialReasons).toEqual(["parse_error"]);
});

it("marks reaching the page cap without an empty page partial", async () => {
  const market = fakeMarket([page(0, 100), page(100, 100), page(200, 100)]);
  const run = await collectBoard(new MarketClient(TOKEN, market.request), { maxPages: 2 });
  expect(run.partialReasons).toEqual(["page_limit"]);
  expect(market.calls).toHaveLength(2);
});

it("sends the token only as a header and keeps it out of the run", async () => {
  const market = fakeMarket([page(0, 3), { body: { jobs: [] } }]);
  const run = await collectBoard(new MarketClient(TOKEN, market.request));
  expect(market.calls[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  expect(JSON.stringify(run)).not.toContain(TOKEN);
  expect(JSON.stringify(run)).not.toMatch(/authorization|bearer/i);
});
