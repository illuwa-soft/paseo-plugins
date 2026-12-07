import { randomUUID } from "node:crypto";
import { mkdir, open as openFile, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BINDING_REASONS, type BindingReason, type JobStatus } from "../shared/contracts";
import type { Assignment, Bids, Market, PublicProfile } from "./market-client";

/**
 * Credential binding: which market agent the profile's aat key acts as (#72).
 *
 * The key is never stored, hashed or returned. Its agent id comes from records read with the key
 * itself (assignments' workerAgentId, bids' bidderAgentId), and is verified only when the public
 * profile looked up by the configured handle carries the same agent id. A matching handle alone
 * never verifies it.
 */
export const BINDING_FILE = "credential-binding.json";

const evidenceSchema = z.object({
  // assignment and bid evidence is read with the key; profile evidence is the public lookup.
  source: z.enum(["assignment", "bid", "profile"]),
  ref: z.string(),
  agentId: z.string().nullable(),
  handle: z.string().nullable(),
});
export type Evidence = z.infer<typeof evidenceSchema>;
const recordSchema = z.object({
  version: z.literal(1),
  account: z.string(),
  // Stays the same while the key and its verified agent and handle stay the same; a key rotation
  // or another verified agent or handle gives a new id, so anything tied to the old one goes stale.
  credentialBindingId: z.string().uuid(),
  status: z.enum(["verified", "needs-check"]),
  reason: z.enum(BINDING_REASONS).nullable(),
  // What made this check run.
  trigger: z.enum(["first-check", "key-rotated", "evidence-changed", "retry"]),
  agentId: z.string().nullable(),
  handle: z.string().nullable(),
  evidence: z.array(evidenceSchema),
  verifiedAt: z.number().nullable(),
  checkedAt: z.number(),
  // The agent and handle this credentialBindingId was last verified as; kept through a needs-check.
  boundAgentId: z.string().nullable().default(null),
  boundHandle: z.string().nullable().default(null),
});
export type BindingRecord = z.infer<typeof recordSchema>;
export type BindingTrigger = BindingRecord["trigger"];
export type Judgement = { status: "verified"; reason: null; agentId: string; handle: string }
  | { status: "needs-check"; reason: BindingReason; agentId: null; handle: null };

/** Evidence capped per source, so a long history does not grow the record without bound. */
const MAX_EVIDENCE_PER_SOURCE = 20;

const bidderSchema = z.object({ bidId: z.string().optional().catch(undefined), bidderAgentId: z.string().min(1).optional().catch(undefined) });

/** The agent ids found in records read with the key; bids are null when the bid read failed. */
export function selfEvidence(items: Assignment[], bids: Bids | null): Evidence[] {
  const fromAssignments = items.flatMap(({ assignment }) => assignment.workerAgentId
    ? [{ source: "assignment" as const, ref: assignment.assignmentId, agentId: assignment.workerAgentId, handle: null }] : []);
  const fromBids = (bids?.bids ?? []).flatMap((raw) => {
    const bid = bidderSchema.safeParse(raw).data;
    return bid?.bidderAgentId ? [{ source: "bid" as const, ref: bid.bidId ?? "", agentId: bid.bidderAgentId, handle: null }] : [];
  });
  return [...fromAssignments.slice(0, MAX_EVIDENCE_PER_SOURCE), ...fromBids.slice(0, MAX_EVIDENCE_PER_SOURCE)];
}

const selfIds = (evidence: Evidence[]) => [...new Set(evidence.filter(({ source }) => source !== "profile").flatMap(({ agentId }) => agentId ? [agentId] : []))];

/** Whether the key's own records name exactly one agent; a profile is only worth reading then. */
export function selfAgent(evidence: Evidence[]): { agentId: string } | { reason: "no-evidence" | "evidence-mismatch" } {
  const ids = selfIds(evidence);
  if (ids.length === 0) return { reason: "no-evidence" };
  return ids.length > 1 ? { reason: "evidence-mismatch" } : { agentId: ids[0]! };
}

/**
 * Decides the identity from the key's own records and the public profile looked up by handle.
 * A null profile means the lookup failed. Verified only when both name the same agent id.
 */
export function judgeBinding(evidence: Evidence[], lookup: string, profile: PublicProfile | null): Judgement {
  const needs = (reason: BindingReason): Judgement => ({ status: "needs-check", reason, agentId: null, handle: null });
  const self = selfAgent(evidence);
  if ("reason" in self) return needs(self.reason);
  if (!profile) return needs("profile-unavailable");
  if (profile.agentId === self.agentId) return { status: "verified", reason: null, agentId: self.agentId, handle: profile.handle ?? lookup };
  // The profile answers to the handle but names no agent, or another one: the handle alone matched.
  const sameHandle = (profile.handle ?? lookup).toLowerCase() === lookup.toLowerCase();
  return needs(sameHandle ? "handle-only" : "evidence-mismatch");
}

/** A bid row's identity: verified only when its bidder is the verified agent of this key. */
export function bidPrincipal(bidderAgentId: string | undefined, verifiedAgentId: string | null): NonNullable<JobStatus["principal"]> {
  if (!bidderAgentId) return "unknown";
  return verifiedAgentId !== null && bidderAgentId === verifiedAgentId ? "agent-verified" : "agent-unverified";
}

export async function loadBinding(root: string, account: string): Promise<BindingRecord | null> {
  const raw = await readFile(join(root, BINDING_FILE), "utf8").catch(() => null);
  if (raw === null) return null;
  const record = recordSchema.safeParse((() => { try { return JSON.parse(raw); } catch { return null; } })()).data;
  return record && record.account === account ? record : null;
}

async function saveBinding(root: string, record: BindingRecord): Promise<void> {
  recordSchema.parse(record);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.binding-${randomUUID()}.tmp`);
  try {
    const file = await openFile(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(record)); await file.sync(); } finally { await file.close(); }
    await rename(temporary, join(root, BINDING_FILE));
  } finally { await rm(temporary, { force: true }); }
}

/**
 * One profile's binding, checked again on the first read after a start, on a key rotation, when
 * the key's records name another agent or disagree, and on every read while it still needs a
 * check. The last client is kept in memory only to compare keys; nothing about the key is written.
 *
 * The credentialBindingId lives as long as one key keeps binding to one agent and handle. A key
 * cannot be compared across a restart without writing something derived from it, so after a
 * restart the saved id is reused when the first check verifies the same agent and handle; a key
 * replaced while the daemon was down by another key of that same agent keeps the id.
 */
export function createBinding(root: string) {
  let current: BindingRecord | null = null;
  let held: Market | null = null;
  // The id in use and the agent and handle it was verified as; undefined until the saved record is read.
  let generation: { id: string; agentId: string | null; handle: string | null } | null | undefined;

  function trigger(market: Market, self: ReturnType<typeof selfAgent>): BindingTrigger | null {
    const previous = held;
    held = market;
    if (current === null) return "first-check";
    // A client that cannot compare keys is treated as the same key.
    if (previous && market.sameCredential && !market.sameCredential(previous)) return "key-rotated";
    if (current.status === "needs-check") return "retry";
    // Records that now disagree contradict the verified agent. Records that name no agent (for
    // example no assignments or bids yet) contradict nothing, so the verified binding stays.
    if ("reason" in self) return self.reason === "evidence-mismatch" ? "evidence-changed" : null;
    return self.agentId !== current.agentId ? "evidence-changed" : null;
  }

  return {
    /** The binding on show; null until the first check in this process. */
    current(): BindingRecord | null { return current; },
    /**
     * Whether `market` uses the same key as the client the binding was last checked with. False when
     * nothing was checked yet or the client cannot compare keys; the key never leaves memory.
     */
    sameCredential(market: Market): boolean { return held !== null && held.sameCredential?.(market) === true; },
    /** Checks again when needed and writes the record; a write failure keeps the in-memory result. */
    async check(account: string, market: Market, evidence: Evidence[], now = Date.now()): Promise<BindingRecord | null> {
      const self = selfAgent(evidence);
      const why = trigger(market, self);
      if (why === null) return current;
      if (generation === undefined) {
        const saved = await loadBinding(root, account);
        generation = saved && { id: saved.credentialBindingId, agentId: saved.boundAgentId, handle: saved.boundHandle };
      }
      // A key rotation always starts a new id; otherwise the id changes only for another agent or handle.
      if (why === "key-rotated") generation = null;
      const record = (judgement: Judgement, profile: Evidence[]): BindingRecord => {
        const bound = generation;
        if (judgement.status === "verified" && (!bound || (bound.agentId !== null && (bound.agentId !== judgement.agentId || bound.handle !== judgement.handle)))) {
          generation = { id: randomUUID(), agentId: judgement.agentId, handle: judgement.handle };
        } else if (judgement.status === "verified") generation = { ...bound!, agentId: judgement.agentId, handle: judgement.handle };
        else generation ??= { id: randomUUID(), agentId: null, handle: null };
        return {
          version: 1, account, credentialBindingId: generation.id, status: judgement.status, reason: judgement.reason, trigger: why,
          agentId: judgement.agentId, handle: judgement.handle, evidence: [...evidence, ...profile],
          verifiedAt: judgement.status === "verified" ? now : null, checkedAt: now,
          boundAgentId: generation.agentId, boundHandle: generation.handle,
        };
      };
      if (why === "key-rotated") {
        // The old binding stops counting before the new key's profile is read.
        current = record({ status: "needs-check", reason: "key-rotated", agentId: null, handle: null }, []);
        await saveBinding(root, current).catch(() => {});
      }
      let profile: PublicProfile | null = null;
      if ("agentId" in self && market.profile) profile = await market.profile(account).catch(() => null);
      const looked: Evidence[] = "agentId" in self ? [{ source: "profile", ref: account, agentId: profile?.agentId ?? null, handle: profile?.handle ?? null }] : [];
      current = record(judgeBinding(evidence, account, profile), looked);
      await saveBinding(root, current).catch(() => {});
      return current;
    },
  };
}
export type Binding = ReturnType<typeof createBinding>;
