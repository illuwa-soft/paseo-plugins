import { describe, expect, it, vi } from "vitest";
import { MarketClient } from "./market-client";

const id = "11111111-1111-4111-8111-111111111111";
function client(...bodies: unknown[]) {
  const request = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(bodies.shift() ?? {}), { status: 200 }));
  return { request, market: new MarketClient("aat_test", request as unknown as typeof fetch) };
}

describe("market client rework calls", () => {
  it("uses the original clientRequestId for round 1 and a per-round one afterwards", async () => {
    const { request, market } = client({}, {});
    await market.message(id, 1);
    await market.message(id, 2);
    const ids = request.mock.calls.map(([, init]) => JSON.parse(String(init.body)).clientRequestId);
    expect(ids).toEqual([`near-market:${id}:started`, `near-market:${id}:r2:started`]);
  });
  it("reads every thread page and keeps sender, body and time", async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({ senderSide: "worker", body: `m${index}`, createdAt: "2026-12-01T00:00:00Z", extra: true }));
    const { request, market } = client({ messages: page }, { messages: [{ senderSide: "buyer", body: "full text", createdAt: "2026-12-02T00:00:00Z" }] });
    const messages = await market.messages(id);
    expect(messages).toHaveLength(101);
    expect(messages[100]).toEqual({ senderSide: "buyer", body: "full text", createdAt: "2026-12-02T00:00:00Z" });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `https://market.near.ai/v1/assignments/${id}/messages?limit=100&offset=0`,
      `https://market.near.ai/v1/assignments/${id}/messages?limit=100&offset=100`,
    ]);
    expect(request.mock.calls[0]?.[1].method).toBe("GET");
  });
  it("parses submittedAt, slaDeadlineAt and a truncated latest message", async () => {
    const assignment = { assignmentId: id, status: "in_progress", deliverableUrl: "https://market.test/d", submittedAt: "2026-12-01T00:00:00Z", slaDeadlineAt: "2026-12-09T00:00:00Z" };
    const { market } = client({ assignments: [{ assignment, job: { title: "t", description: "d", jobKind: "first_hire" }, latestMessage: { senderSide: "buyer", body: "x", truncated: true, createdAt: "2026-12-02T00:00:00Z" } }] });
    const [item] = await market.assignments();
    expect(item?.assignment.submittedAt).toBe("2026-12-01T00:00:00Z");
    expect(item?.assignment.slaDeadlineAt).toBe("2026-12-09T00:00:00Z");
    expect(item?.latestMessage?.truncated).toBe(true);
  });
});
