import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { PluginServerContext, PluginSettings } from "@getpaseo/plugin/server";
import { z } from "zod";
import { WEBHOOK_HOST, WEBHOOK_PORT, WEBHOOK_PREFIX, webhookPath, configuredProfiles, type settingsSchema, type Config, type WebhookStatus } from "../shared/contracts";
import { createAnnouncer } from "./attention";
import { HostUnavailable, PollerStopped, type Delivery, type DeliveryResult } from "./delivery";
import { VaultLocked } from "./market-client";

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_SKEW_SECONDS = 300;
const LISTEN_RETRY_MS = 30_000;

const payloadSchema = z.object({ event: z.string().min(1).max(128), assignment_id: z.string().optional() });
const uuid = z.string().uuid();

export interface WebhookOptions {
  settings: Pick<PluginSettings<typeof settingsSchema>, "read" | "subscribe">;
  notifications: Pick<PluginServerContext["notifications"], "send">;
  deliver(config: Config, delivery: Delivery): Promise<DeliveryResult>;
  readSecret(config: Config): Promise<string>;
  /** Shared with the polling tick so each assignment is announced once; defaults to a private one. */
  announce?(assignmentId: string, phase: string, config: Config): void | Promise<void>;
  host?: string;
  port?: number;
}

type Reason =
  | "unknown-handle" | "method" | "too-large" | "unsigned" | "timestamp" | "signature" | "invalid-request"
  | "settings-invalid" | "vault-locked" | "secret-unavailable" | "host-unavailable" | "processing-failed";

// Outcomes that never notify or count as a failure, whatever their status.
// "not-found" is any path outside the market prefix: answered 404.
// "stopping" is a request that reached a stopping plugin: 503, so the market retries.
const QUIET = ["ok", "duplicate", "ping", "pending", "attention", "not-found", "stopping"] as const;
type Quiet = (typeof QUIET)[number];
// isFailure narrows to Reason, which is sound only while no reason is in both lists.
const disjoint: [Extract<Reason, Quiet>] extends [never] ? true : never = true;
void disjoint;
const quietReasons: ReadonlySet<string> = new Set(QUIET);
interface Outcome { status: number; reason: Reason | Quiet }
const isFailure = (reason: Outcome["reason"]): reason is Reason => !quietReasons.has(reason);

// User-facing notification bodies. They never carry a secret, token, header, or payload text.
const reasonMessages = (address: string): Record<Reason | "listen-failed", string> => ({
  "unknown-handle": "설정한 handle과 다른 webhook 경로로 요청이 와서 404로 답했습니다.",
  method: "POST가 아닌 webhook 요청을 거부했습니다.",
  "too-large": "크기 상한을 넘는 webhook 요청을 413으로 거부했습니다.",
  unsigned: "서명 헤더가 없는 webhook 요청을 401로 거부했습니다.",
  timestamp: `시각이 ±${MAX_SKEW_SECONDS}초를 벗어난 webhook 요청을 401로 거부했습니다.`,
  signature: "서명이 맞지 않는 webhook 요청을 401로 거부했습니다.",
  "invalid-request": "형식이 잘못된 webhook 요청을 400으로 거부했습니다.",
  "settings-invalid": "설정을 읽을 수 없어 webhook 요청을 503으로 거부했습니다.",
  "vault-locked": "Bitwarden이 잠겨 webhook 서명을 검증할 수 없어 503으로 거부했습니다. 호스트에서 rbw unlock을 실행해 주세요.",
  "secret-unavailable": "webhook signing secret 항목을 읽을 수 없어 503으로 거부했습니다. 설정의 항목 이름을 확인해 주세요.",
  "host-unavailable": "polling이 꺼져 있고 호스트 연결도 없어 hire.created에 503으로 답했습니다. polling을 켜거나 NEAR Market 화면을 한 번 열어 주세요.",
  "processing-failed": "hire.created를 일시적인 오류로 처리하지 못해 5xx로 답했습니다. 마켓이 재전송합니다.",
  "listen-failed": `webhook 수신 포트를 열지 못했습니다. ${address}을 다른 프로세스가 쓰는지 확인해 주세요.`,
});

/** Compares `sha256=<hex>` against HMAC-SHA256(secret, "<timestamp>.<raw body>") in constant time. */
export function signatureMatches(secret: string, timestamp: string, body: Buffer, header: string): boolean {
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header);
  if (!match?.[1]) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(match[1], "hex"));
}

function single(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : null;
}

// Drains the whole body so the client always reads the answer; the server's requestTimeout bounds a slow sender.
function readBody(request: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    request.on("end", () => resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/**
 * The loopback webhook receiver. It listens only while `webhookEnabled` is on,
 * and answers 2xx only for a verified delivery it has recorded: handled, left
 * pending for polling, or in a state no redelivery can change.
 */
export function startWebhook(options: WebhookOptions) {
  const host = options.host ?? WEBHOOK_HOST;
  const wantedPort = options.port ?? WEBHOOK_PORT;
  let server: Server | null = null;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastFailure: Reason | "listen-failed" | null = null;
  const announce = options.announce ?? createAnnouncer(options.notifications);
  const messages = reasonMessages(`${host}:${wantedPort}`);
  const profiles = new Map<string, WebhookStatus>();
  const status: WebhookStatus = { phase: "starting", lastDeliveryAt: null, lastResult: null, consecutiveFailures: 0 };

  function report(reason: Reason | "listen-failed"): void {
    status.consecutiveFailures += reason === "listen-failed" ? 0 : 1;
    if (reason !== "listen-failed") status.lastResult = reason;
    if (lastFailure === reason) return;
    lastFailure = reason;
    const count = status.consecutiveFailures > 0 ? ` (연속 실패 ${status.consecutiveFailures}회)` : "";
    void options.notifications.send({ title: "NEAR Market webhook", body: `${messages[reason]}${count}`, key: `webhook-${reason}`, open: { type: "screen", screenId: "market" } }).catch(() => {});
  }

  async function answer(request: IncomingMessage, select: (handle: string) => void): Promise<Outcome> {
    const path = (request.url ?? "").split("?", 1)[0] ?? "";
    const body = await readBody(request);
    if (!path.startsWith(WEBHOOK_PREFIX)) return { status: 404, reason: "not-found" };
    const document = await options.settings.read().catch(() => null);
    if (!document || document.status !== "ready") return { status: 503, reason: "settings-invalid" };
    const config = configuredProfiles(document.values).find((profile) => path === webhookPath(profile.handle) && profile.webhookEnabled);
    if (!config) return { status: 404, reason: "unknown-handle" };
    select(config.handle);
    if (request.method !== "POST") return { status: 405, reason: "method" };
    if (body === null) return { status: 413, reason: "too-large" };
    const timestamp = single(request.headers["x-market-timestamp"]);
    const signature = single(request.headers["x-market-signature"]);
    const deliveryId = single(request.headers["x-market-delivery"]);
    if (!timestamp || !signature) return { status: 401, reason: "unsigned" };
    if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return { status: 401, reason: "timestamp" };
    let secret: string;
    try { secret = await options.readSecret(config); }
    catch (error) { return { status: 503, reason: error instanceof VaultLocked ? "vault-locked" : "secret-unavailable" }; }
    if (!signatureMatches(secret, timestamp, body, signature)) return { status: 401, reason: "signature" };
    if (!deliveryId || !/^[A-Za-z0-9-]{1,128}$/.test(deliveryId)) return { status: 400, reason: "invalid-request" };
    let payload: z.infer<typeof payloadSchema>;
    try { payload = payloadSchema.parse(JSON.parse(body.toString("utf8"))); }
    catch { return { status: 400, reason: "invalid-request" }; }
    if (payload.event === "webhook.ping") return { status: 200, reason: "ping" };
    const assignmentId = payload.assignment_id ?? null;
    if (payload.event === "hire.created" && !uuid.safeParse(assignmentId).success) return { status: 400, reason: "invalid-request" };
    try {
      const result = await options.deliver(config, { id: deliveryId, event: payload.event, assignmentId });
      if (result.kind === "attention") {
        await announce(result.assignmentId, result.phase, config);
        return { status: 200, reason: "attention" };
      }
      if (result.kind === "pending") return { status: 202, reason: "pending" };
      return { status: 200, reason: result.kind === "duplicate" ? "duplicate" : "ok" };
    } catch (error) {
      if (error instanceof VaultLocked) return { status: 503, reason: "vault-locked" };
      if (error instanceof HostUnavailable) return { status: 503, reason: "host-unavailable" };
      if (error instanceof PollerStopped) return { status: 503, reason: "stopping" };
      return { status: 500, reason: "processing-failed" };
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let outcome: Outcome;
    let handle: string | undefined;
    try { outcome = await answer(request, (value) => { handle = value; }); }
    catch { outcome = { status: 500, reason: "processing-failed" }; }
    if (outcome.status < 300) {
      status.consecutiveFailures = 0;
      status.lastDeliveryAt = Date.now();
      status.lastResult = outcome.reason;
      lastFailure = null;
    } else if (isFailure(outcome.reason)) {
      report(outcome.reason);
    }
    if (handle && outcome.reason !== "stopping") {
      const profile = profiles.get(handle) ?? { ...status, lastDeliveryAt: null, consecutiveFailures: 0 };
      profile.lastResult = outcome.reason;
      profile.consecutiveFailures = outcome.status < 300 ? 0 : profile.consecutiveFailures + 1;
      if (outcome.status < 300) profile.lastDeliveryAt = Date.now();
      profiles.set(handle, profile);
    }
    response.writeHead(outcome.status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(outcome.status < 300 ? { ok: true } : { error: outcome.reason }));
  }

  function listen(): Promise<void> {
    const next = createServer((request, response) => { void handle(request, response); });
    next.requestTimeout = 30_000;
    next.headersTimeout = 10_000;
    return new Promise((resolve) => {
      next.once("error", () => {
        status.phase = "listen-failed";
        report("listen-failed");
        if (!stopped) retry = setTimeout(() => { void sync(); }, LISTEN_RETRY_MS);
        resolve();
      });
      next.listen(wantedPort, host, () => { server = next; status.phase = "listening"; lastFailure = null; resolve(); });
    });
  }

  async function close(): Promise<void> {
    const current = server;
    server = null;
    if (!current) return;
    await new Promise<void>((resolve) => { current.close(() => resolve()); current.closeAllConnections(); });
  }

  let chain: Promise<unknown> = Promise.resolve();
  function sync(): Promise<number | null> {
    const run = chain.then(async () => {
      if (retry) { clearTimeout(retry); retry = undefined; }
      const document = await options.settings.read().catch(() => null);
      const wanted = !stopped && document?.status === "ready" && configuredProfiles(document.values).some((profile) => profile.webhookEnabled);
      if (!wanted) {
        await close();
        status.phase = stopped ? "off" : !document ? "status-unavailable" : document.status === "invalid" ? "invalid-settings" : "off";
      }
      else if (!server) await listen();
      return server ? (server.address() as AddressInfo).port : null;
    });
    chain = run.catch(() => {});
    return run;
  }

  const unsubscribe = options.settings.subscribe(() => { void sync(); });
  void sync();
  return {
    /** Resolves with the bound port, or null when not listening, once pending changes apply. */
    ready(): Promise<number | null> { return sync(); },
    status(handle?: string, enabled = true): WebhookStatus {
      if (handle === undefined) return { ...status };
      return { lastDeliveryAt: null, lastResult: null, consecutiveFailures: 0, ...profiles.get(handle), phase: enabled ? status.phase : "off" };
    },
    async stop(): Promise<void> {
      stopped = true;
      unsubscribe();
      await sync();
    },
  };
}
