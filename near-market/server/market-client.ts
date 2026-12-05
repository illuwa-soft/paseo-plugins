import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { Config } from "../shared/contracts";

const run = promisify(execFile);
const itemSchema = z.object({
  assignment: z.object({ assignmentId: z.string().uuid(), status: z.string(), deliverableUrl: z.string().nullable().optional() }),
  job: z.object({ title: z.string(), description: z.string(), jobKind: z.string() }),
  latestMessage: z.object({ body: z.string() }).nullable().optional(),
});
export type Assignment = z.infer<typeof itemSchema>;
export interface Market {
  assignments(): Promise<Assignment[]>;
  start(id: string): Promise<void>;
  message(id: string): Promise<void>;
  submit(id: string, markdown: string): Promise<void>;
}
export class MarketError extends Error {
  constructor(readonly status: number, readonly retryAfterMs: number) { super(`market_http_${status}`); }
}
export class VaultLocked extends Error { constructor() { super("vault_locked"); } }
export class TokenInvalid extends Error { constructor() { super("vault_token_invalid"); } }

async function readVaultItem(folder: string, item: string): Promise<string> {
  // Never include subprocess stderr, the value, or request headers in surfaced errors.
  try { await run("rbw", ["unlocked"], { timeout: 10_000 }); } catch { throw new VaultLocked(); }
  let stdout: string;
  try { ({ stdout } = await run("rbw", ["get", "--folder", folder, item], { timeout: 10_000, maxBuffer: 64 * 1024 })); }
  catch { throw new Error("vault_item_unavailable"); }
  return stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

export async function readToken(config: Config): Promise<string> {
  const token = await readVaultItem(config.bitwardenFolder, config.bitwardenItem);
  if (!/^aat_[a-f0-9]{32}$/.test(token)) throw new TokenInvalid();
  return token;
}

/** The webhook signing secret, read per request so a rotation needs no reload. */
export async function readSigningSecret(config: Config): Promise<string> {
  const secret = await readVaultItem(config.bitwardenFolder, config.webhookSecretItem);
  if (!/^\S+$/.test(secret)) throw new Error("vault_secret_invalid");
  return secret;
}

export class MarketClient implements Market {
  constructor(private readonly token: string, private readonly request: typeof fetch = fetch) {}
  private async call(path: string, body?: object): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
    const response = await this.request(`https://market.near.ai/v1/${path}`, {
      method: body === undefined ? "GET" : "POST", redirect: "error", signal: controller.signal,
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const delay = Number(response.headers.get("retry-after"));
      throw new MarketError(response.status, Number.isFinite(delay) ? Math.max(0, delay * 1000) : 0);
    }
    return await response.json();
    } finally { clearTimeout(timer); }
  }
  async assignments(): Promise<Assignment[]> {
    const items: Assignment[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = z.object({ assignments: z.array(itemSchema) }).parse(await this.call(`agents/me/assignments?status=all&limit=100&offset=${offset}`));
      items.push(...page.assignments);
      if (page.assignments.length < 100) return items;
    }
  }
  async start(id: string): Promise<void> { await this.call(`assignments/${id}/start`, {}); }
  async message(id: string): Promise<void> {
    await this.call(`assignments/${id}/messages`, { body: "Paseo 작업자가 배정을 확인했습니다. 결과를 준비한 뒤 제출하겠습니다.", clientRequestId: `near-market:${id}:started` });
  }
  async submit(id: string, markdown: string): Promise<void> {
    const result = z.object({ status: z.literal("submitted") }).parse(await this.call(`assignments/${id}/submit`, { deliverableMarkdown: markdown }));
    void result;
  }
}
