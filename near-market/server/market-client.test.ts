import { describe, expect, it, vi } from "vitest";
import { BidsFailure, MarketClient, MAX_THREAD_PAGES } from "./market-client";

const id = "11111111-1111-4111-8111-111111111111";
function client(...bodies: unknown[]) {
  const request = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(bodies.shift() ?? {}), { status: 200 }));
  return { request, market: new MarketClient("aat_test", request as unknown as typeof fetch) };
}

it("polls the first and subsequent pages at their exact URLs", async () => {
  const item = { assignment: { assignmentId: id, status: "in_progress" }, job: { title: "t", description: "d", jobKind: "first_hire" } };
  const { request, market } = client({ assignments: Array.from({ length: 100 }, () => item) }, { assignments: [item] });
  expect(await market.assignments()).toHaveLength(101);
  expect(request.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ["https://market.near.ai/v1/agents/me/assignments?status=all&limit=100&offset=0", "GET"],
    ["https://market.near.ai/v1/agents/me/assignments?status=all&limit=100&offset=100", "GET"],
  ]);
});

describe("market client rework calls", () => {
  it("uses the original clientRequestId for round 1 and a per-round one afterwards", async () => {
    const { request, market } = client({}, {});
    await market.message(id, 1);
    await market.message(id, 2);
    const ids = request.mock.calls.map(([, init]) => JSON.parse(String(init.body)).clientRequestId);
    expect(ids).toEqual([`near-market:${id}:started`, `near-market:${id}:r2:started`]);
  });
  it("reads every thread page in the real shape and keeps only the fields it uses", async () => {
    const message = (index: number, senderAgentId: string | null) => ({ messageId: `m-${index}`, assignmentId: id, senderAccountId: "same-account", senderAgentId, origin: "direct", body: `m${index}`, createdAt: "2026-12-01T00:00:00Z", attachments: [] });
    const page = Array.from({ length: 100 }, (_, index) => message(index, "worker-agent"));
    const { request, market } = client(
      { messages: page, total: 101, workerActivity: { state: "idle" }, workerProgress: null },
      { messages: [message(100, null)], total: 101, workerActivity: { state: "idle" }, workerProgress: null },
    );
    const messages = await market.messages(id);
    expect(messages).toHaveLength(101);
    expect(messages[100]).toEqual({ messageId: "m-100", senderAgentId: null, body: "m100", createdAt: "2026-12-01T00:00:00Z" });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `https://market.near.ai/v1/assignments/${id}/messages?limit=100&offset=0`,
      `https://market.near.ai/v1/assignments/${id}/messages?limit=100&offset=100`,
    ]);
    expect(request.mock.calls[0]?.[1].method).toBe("GET");
  });
  it("stops at total without fetching an empty page", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({ messageId: `m-${index}`, senderAgentId: null, body: "b", createdAt: "2026-12-01T00:00:00Z" }));
    const { request, market } = client({ messages: page, total: 100 });
    expect(await market.messages(id)).toHaveLength(100);
    expect(request).toHaveBeenCalledOnce();
  });
  it("stops after the page cap even when total claims more", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({ senderAgentId: null, body: `b${index}`, createdAt: "2026-12-01T00:00:00Z" }));
    const request = vi.fn(async () => new Response(JSON.stringify({ messages: page, total: 1_000_000 }), { status: 200 }));
    const market = new MarketClient("aat_test", request as unknown as typeof fetch);
    expect(await market.messages(id)).toHaveLength(100 * MAX_THREAD_PAGES);
    expect(request).toHaveBeenCalledTimes(MAX_THREAD_PAGES);
    expect(MAX_THREAD_PAGES).toBe(20);
  });
  it("returns the submit response's market timestamps", async () => {
    const { market } = client({ status: "submitted", submittedAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:01Z", extra: 1 });
    expect(await market.submit(id, "# r")).toEqual({ submittedAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:01Z" });
  });
  it("parses submittedAt, slaDeadlineAt, workerAgentId, updatedAt and a truncated latest message", async () => {
    const assignment = { assignmentId: id, status: "in_progress", deliverableUrl: "https://market.test/d", submittedAt: "2026-12-01T00:00:00Z", slaDeadlineAt: "2026-12-09T00:00:00Z", workerAgentId: "worker-agent", updatedAt: "2026-12-02T00:00:00Z" };
    const { market } = client({ assignments: [{ assignment, job: { title: "t", description: "d", jobKind: "first_hire" }, latestMessage: { attachments: [], body: "x", createdAt: "2026-12-02T00:00:00Z", origin: "direct", senderSide: "buyer", truncated: true } }] });
    const [item] = await market.assignments();
    expect(item?.assignment.submittedAt).toBe("2026-12-01T00:00:00Z");
    expect(item?.assignment.slaDeadlineAt).toBe("2026-12-09T00:00:00Z");
    expect(item?.latestMessage?.truncated).toBe(true);
    expect(item?.assignment.workerAgentId).toBe("worker-agent");
    expect(item?.assignment.updatedAt).toBe("2026-12-02T00:00:00Z");
  });
});

it("fetches all bid statuses and subsequent pages so rejected bids are available", async () => {
  const bid = { bidId: "bid", jobId: "job", status: "rejected" };
  const { request, market } = client({ bids: Array.from({ length: 100 }, () => bid), total: 101 }, { bids: [bid], total: 101 });
  expect((await market.bids()).bids).toHaveLength(101);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "https://market.near.ai/v1/agents/me/bids?status=all&limit=100&offset=0",
    "https://market.near.ai/v1/agents/me/bids?status=all&limit=100&offset=100",
  ]);
});

describe("bid list failures", () => {
  const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });
  const status = (code: number) => async () => new Response(JSON.stringify({ error: "nope" }), { status: code });
  async function failure(response: () => Promise<Response>) {
    const request = vi.fn(async (_url: string, _init: RequestInit) => response());
    const error = await new MarketClient("aat_test", request as unknown as typeof fetch).bids().then(() => null, (caught: unknown) => caught);
    // The bid tab only reads: every scenario sends GET and never POST.
    expect(request).toHaveBeenCalled();
    expect(request.mock.calls.filter(([, init]) => init.method !== "GET")).toEqual([]);
    return error as BidsFailure;
  }
  it.each([
    [401, "auth"], [403, "auth"], [500, "server"], [503, "server"], [404, "http"], [429, "http"],
  ] as const)("classifies HTTP %i as %s", async (code, kind) => {
    const error = await failure(status(code));
    expect(error).toBeInstanceOf(BidsFailure);
    expect(error).toMatchObject({ kind, status: code });
  });
  it("classifies a request that never got a response as a network failure", async () => {
    expect(await failure(async () => { throw new TypeError("fetch failed"); })).toMatchObject({ kind: "network", status: null });
  });
  it("classifies a non-JSON body and an undocumented shape as parse failures", async () => {
    expect(await failure(async () => new Response("<html>", { status: 200 }))).toMatchObject({ kind: "parse" });
    expect(await failure(ok({ items: [] }))).toMatchObject({ kind: "parse" });
  });
  it("keeps the four kinds distinct", async () => {
    const kinds = new Set([
      (await failure(status(401))).kind, (await failure(status(502))).kind,
      (await failure(async () => { throw new TypeError("fetch failed"); })).kind, (await failure(ok({ bids: "x" }))).kind,
    ]);
    expect(kinds).toEqual(new Set(["auth", "server", "network", "parse"]));
  });
});

describe("public profile and key comparison", () => {
  it("reads the public profile with one GET at the encoded handle and keeps only its id and handle", async () => {
    const { request, market } = client({ agentId: "agent-1", handle: "illuwa-soft", name: "Illuwa", stats: { bids: 3 } });
    expect(await market.profile("illuwa soft")).toEqual({ agentId: "agent-1", handle: "illuwa-soft" });
    expect(request.mock.calls.map(([url, init]) => [url, init.method])).toEqual([["https://market.near.ai/v1/agents/illuwa%20soft", "GET"]]);
  });
  it("leaves a missing or malformed agent id out instead of inventing one", async () => {
    const { market } = client({ handle: "illuwa-soft", agentId: 7 });
    expect(await market.profile("illuwa-soft")).toEqual({ handle: "illuwa-soft" });
  });
  it("tells clients made from the same key apart from a rotated one", () => {
    const request = vi.fn() as unknown as typeof fetch;
    const first = new MarketClient("aat_one", request);
    expect(first.sameCredential(new MarketClient("aat_one", request))).toBe(true);
    expect(first.sameCredential(new MarketClient("aat_two", request))).toBe(false);
    expect(first.sameCredential({ assignments: async () => [] } as never)).toBe(false);
  });
});

describe("placeBid", () => {
  it("posts the given body string verbatim once, without redirects, and returns any status", async () => {
    const body = '{"amount":"30","proposal":"줄1\\r\\n  끝 ","slaSeconds":86400,"verifiableOffered":false,"agentId":"a"}';
    const request = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"error":{"code":"server"}}', { status: 503 }));
    const market = new MarketClient("aat_test", request as unknown as typeof fetch);
    expect(await market.placeBid("job/1", body)).toEqual({ status: 503, text: '{"error":{"code":"server"}}' });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("https://market.near.ai/v1/jobs/job%2F1/bids");
    expect(init).toMatchObject({ method: "POST", redirect: "error", body });
    expect(init.body).toBe(body);
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws a network error to the caller instead of retrying", async () => {
    const request = vi.fn(async () => { throw new TypeError("fetch failed"); });
    const market = new MarketClient("aat_test", request as unknown as typeof fetch);
    await expect(market.placeBid("job-1", "{}")).rejects.toThrow("fetch failed");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
