import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Synthetic JobView from https://market.near.ai/openapi.json (sha256 17fb1089...a2c5); test-only.
const base: Record<string, unknown> = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "board-job.json"), "utf8"));

/** A JobView built from the openapi.json schema with a few fields replaced. */
export function job(index: number, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...base, jobId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, title: `Synthetic job ${index}`, ...patch };
}

export const TOKEN = `aat_${"0123456789abcdef".repeat(2)}`;

type Reply = { status?: number; body: unknown } | Error;

/**
 * A fake market: answers each request with the next reply and records method, URL and body of
 * every request, so a test can assert what was sent and that nothing was a POST.
 */
export function fakeMarket(replies: Reply[]) {
  const calls: { method: string; url: string; body: unknown; headers: Record<string, string> }[] = [];
  const request = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ method: init?.method ?? "GET", url: String(url), body: init?.body, headers: { ...(init?.headers as Record<string, string> | undefined) } });
    const reply = replies.shift() ?? { body: { jobs: [] } };
    if (reply instanceof Error) throw reply;
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  return { request: request as typeof fetch, calls, posts: () => calls.filter((call) => call.method !== "GET").length };
}
