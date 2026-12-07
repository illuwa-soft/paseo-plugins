import { z } from "zod";
import type { JobStatus } from "../shared/contracts";
import { MAX_REWORK_ROUNDS } from "./assignment";
import { bidPrincipal } from "./binding";
import type { Assignment, Bids } from "./market-client";
import type { Row, State } from "./state";

const bidSchema = z.object({
  bidId: z.string().optional().catch(undefined),
  jobId: z.string().optional().catch(undefined),
  bidderAgentId: z.string().optional().catch(undefined),
  status: z.string().optional().catch(undefined),
  createdAt: z.string().optional().catch(undefined),
  updatedAt: z.string().optional().catch(undefined),
  amount: z.union([z.string(), z.number()]).optional().catch(undefined),
});
type Bid = z.infer<typeof bidSchema>;
type History = JobStatus["history"];

function time(value: string | null | undefined): number | null {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : null;
}
function amount(value: string | number | null | undefined, token?: string | null): JobStatus["amount"] {
  return value == null ? null : { value: String(value), token: token ?? null };
}
function append(history: History, event: string, at: number | null, round?: number): void {
  if (at !== null && !history.some((entry) => entry.at === at && entry.event === event)) {
    history.push(round === undefined ? { event, at } : { event, at, round });
  }
}
function marketState({ assignment }: Assignment): string {
  if (assignment.status === "in_progress" && assignment.deliverableUrl) return assignment.submittedAt ? "rework" : "redo";
  return assignment.status;
}
export function observeJob(item: Assignment, state: State, row: Row | undefined): boolean {
  const { assignment } = item;
  const observations = state.observations ??= {};
  const history = observations[assignment.assignmentId] ??= [];
  const count = history.length;
  append(history, "assigned", time(assignment.createdAt));
  append(history, "started", time(assignment.startedAt));
  const submitted = time(assignment.submittedAt);
  const round = row?.round ?? 1;
  const isPrevious = marketState(item) === "rework" && round > 1 && row?.marketSubmittedAt !== assignment.submittedAt;
  append(history, "submitted", submitted, isPrevious ? round - 1 : round);
  const status = marketState(item);
  if (status !== "in_progress" && status !== "submitted") {
    append(history, status, time(status === "accepted" ? assignment.acceptedAt ?? assignment.finalizedAt ?? assignment.updatedAt : assignment.finalizedAt ?? assignment.updatedAt));
  }
  const changed = history.length !== count;
  if (history.length > 100) history.splice(0, history.length - 100);
  return changed;
}
export const isReopened = (item: Assignment) => ["rework", "redo"].includes(marketState(item)) && item.job.jobKind !== "competition";

function assignedJob(item: Assignment, bid: Bid | undefined, state: State): JobStatus {
  const { assignment: a, job } = item;
  const row = state.rows[a.assignmentId];
  const jobId = a.jobId ?? job.jobId ?? null;
  const status = marketState(item);
  const stopped = a.status === "in_progress" && (row?.phase === "blocked" || row?.phase === "uncertain");
  const finished = ["accepted", "cancelled", "dispute_resolved"].includes(status);
  const history = [...(state.observations?.[a.assignmentId] ?? [])];
  for (const event of state.deliveries ?? []) {
    if (event.assignmentId === a.assignmentId) append(history, event.event, event.at);
  }
  append(history, "bid", time(bid?.createdAt));
  return {
    id: jobId ?? a.assignmentId, jobId, assignmentId: a.assignmentId, title: job.title,
    amount: amount(a.escrowAmount, a.escrowToken),
    bid: a.bidId || bid ? { at: time(bid?.createdAt), amount: amount(bid?.amount) } : null,
    result: stopped ? "failed" : a.bidId ? "won" : "assigned",
    state: stopped ? row.phase : status,
    group: stopped || status === "disputed" || status === "redo" ? "action" : finished ? "finished" : "progress",
    round: row?.round ?? 1, changes: row?.changeRequests ?? 0,
    testRun: job.jobKind === "instant" && !!a.escrowAmount && Number(a.escrowAmount) === 0 && !a.bidId,
    autoAcceptAt: time(item.autoAcceptAt), agentId: row?.agentId ?? null, workspaceId: null,
    canRework: stopped && isReopened(item) && (row.phase === "uncertain" || row.resume !== undefined || (row.changeRequests ?? 0) >= MAX_REWORK_ROUNDS),
    history: history.sort((a, b) => a.at - b.at),
  };
}
function bidKey(bid: Bid): string | undefined { return bid.jobId; }
const open = (bid: Bid) => bid.status === "pending";

/**
 * Projects assignments and bids; a null bid list means no bid read has succeeded yet. A bid row is
 * agent-verified only when its bidder is the key's verified agent id.
 */
export function projectJobs(items: Assignment[], bids: Bids | null, state: State, verifiedAgentId: string | null = null) {
  const parsed = (bids?.bids ?? []).flatMap((raw) => {
    const bid = bidSchema.safeParse(raw).data;
    return bid ? [bid] : [];
  });
  const byJob = new Map<string, Bid>();
  const byBid = new Map<string, Bid>();
  for (const bid of [...parsed].sort((a, b) => (time(a.createdAt) ?? 0) - (time(b.createdAt) ?? 0))) {
    const key = bidKey(bid);
    if (key) byJob.set(key, bid);
    if (bid.bidId) byBid.set(bid.bidId, bid);
  }
  const jobs = new Map<string, JobStatus>();
  for (const item of [...items].sort((a, b) => (time(a.assignment.updatedAt) ?? 0) - (time(b.assignment.updatedAt) ?? 0))) {
    const { assignment: a } = item;
    const jobId = a.jobId ?? item.job.jobId;
    const candidate = jobId ? byJob.get(jobId) : undefined;
    const bid = a.bidId ? byBid.get(a.bidId) ?? (candidate?.bidId ? undefined : candidate) : undefined;
    const job = assignedJob(item, bid, state);
    const previous = jobs.get(job.id);
    if (previous) {
      for (const entry of previous.history) append(job.history, entry.event, entry.at, entry.round);
      job.history.sort((left, right) => left.at - right.at);
    }
    jobs.set(job.id, job);
  }
  // AgentBidView has no title or currency; only an assignment can supply a known title.
  const titles = new Map(items.map((item) => [item.assignment.jobId ?? item.job.jobId, item.job.title]));
  const bidRows: JobStatus[] = parsed.flatMap<JobStatus>((bid) => {
    if (!bid.bidId || !bid.jobId) return [];
    const history: History = [];
    append(history, "bid", time(bid.createdAt));
    const result = bid.status === "accepted" ? "won" : ["rejected", "withdrawn"].includes(bid.status ?? "") ? "lost" : null;
    if (result) append(history, result, time(bid.updatedAt));
    return [{
      id: bid.bidId, jobId: bid.jobId, assignmentId: null, title: titles.get(bid.jobId) ?? bid.jobId, amount: null,
      bid: { at: time(bid.createdAt), amount: amount(bid.amount) }, result,
      state: bid.status ?? "bid", group: bid.status === "pending" ? "progress" : "finished",
      round: null, changes: 0, testRun: false, autoAcceptAt: null, agentId: null,
      workspaceId: null, canRework: false, history,
      principal: bidPrincipal(bid.bidderAgentId, verifiedAgentId),
    }];
  }).sort((a, b) => (b.bid?.at ?? 0) - (a.bid?.at ?? 0));
  const counted = parsed.filter(open).length;
  const unknown = !bids || parsed.some((bid) => !bid.status) || parsed.length < bids.bids.length || bids.total > bids.bids.length;
  return { jobs: [...jobs.values()].reverse(), bids: bidRows, openBids: unknown ? null : counted };
}
