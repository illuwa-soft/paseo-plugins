import type { PluginServerContext } from "@getpaseo/plugin/server";
import { openMarketWorkspace, queryProfiles, readDashboard, readStatus, startRework } from "./shared/contracts";
import type { Host } from "./server/agent";
import type { Config } from "./shared/contracts";
import { MarketClient, readSigningSecret, readToken } from "./server/market-client";
import { manageProfiles } from "./server/profiles";
import { startWebhook } from "./server/webhook";
import { readRecommendations } from "./shared/recommendation";
import { defaultDeps as recommendationDeps, startRecommendations } from "./server/recommend/service";
import { economicsSettings, saveInputs } from "./shared/economics";
import { workloadOf } from "./server/recommend/workload";
import { readResearchBudget, saveResearchBudget, startResearch } from "./shared/research";
import { researchService } from "./server/research/service";
import { readResearchStatus, resumeResearch } from "./shared/research-status";
import { recommendationRoot } from "./server/recommend/store";
import { approveApproval, prepareApproval } from "./shared/approval";
import { approvalService } from "./server/approval/service";
import { currentInputsOf } from "./server/approval/current";
import { readBidAttempt, submissionSettings, submitBid, writeGateOf } from "./shared/submission";
import { submissionService } from "./server/submission/service";
import { readAudit } from "./shared/audit";
import { auditService } from "./server/audit/service";
import { observedKinds } from "./server/audit/observations";
import { startRetention } from "./server/audit/retention";

export default function contribute(server: PluginServerContext) {
  const runtime = manageProfiles(server);
  async function verifiedProfile(config: Config) {
    return (await runtime.read()).find(({ config: current }) => current.handle === config.handle &&
      current.webhookEnabled && current.bitwardenFolder === config.bitwardenFolder &&
      current.webhookSecretItem === config.webhookSecretItem);
  }
  const webhook = startWebhook({
    settings: runtime.settings,
    notifications: server.notifications,
    async deliver(config, delivery) {
      const selected = await verifiedProfile(config);
      if (!selected) throw new Error("profile_unavailable");
      return selected.worker.deliver(selected.config, delivery);
    },
    async announce(id, phase, config) {
      (await verifiedProfile(config))?.worker.announce(id, phase);
    },
    readSecret: readSigningSecret,
  });
  async function dashboard(paseo: Host, query?: { handle?: string | undefined }) {
    const entries = await runtime.read(paseo);
    if (query) entries.filter(({ config }) => !query.handle || config.handle === query.handle).forEach(({ worker }) => worker.query());
    return { profiles: entries.map(({ config, worker }) => ({
      ...worker.dashboard(config),
      webhook: webhook.status(config.handle, config.webhookEnabled),
    })) };
  }
  server.handle(readStatus, async (_input, { paseo }) => {
    const [entry] = await runtime.read(paseo);
    if (!entry) return { phase: "disabled", lastPollAt: null, nextPollAt: null, assignments: [], webhook: webhook.status() };
    return { ...entry.worker.status(), webhook: webhook.status(entry.config.handle, entry.config.webhookEnabled) };
  });
  server.handle(readDashboard, (_input, { paseo }) => dashboard(paseo));
  server.handle(queryProfiles, (input, { paseo }) => dashboard(paseo, input));
  server.handle(startRework, async ({ handle, assignmentId }, { paseo }) => {
    const selected = (await runtime.read(paseo)).find(({ config }) => config.handle === handle);
    return { started: selected ? await selected.worker.rework(selected.config, assignmentId) : false };
  });
  server.handle(openMarketWorkspace, async ({ handle }, { paseo }) => {
    const selected = (await runtime.read(paseo)).find(({ config }) => config.handle === handle);
    return { workspaceId: selected ? await selected.worker.browserWorkspace() : null };
  });
  const economics = server.registerSettings(economicsSettings);
  // The poller's last read of this key's bids and assignments; neither the recommendation nor the research side makes a market call for it.
  async function workload(handle: string) {
    const entry = (await runtime.read()).find(({ config }) => config.handle === handle);
    return workloadOf(entry ? entry.worker.dashboard(entry.config) : null);
  }
  const recommendations = startRecommendations(runtime.settings, { ...recommendationDeps, economics, workload });
  server.handle(readRecommendations, (input) => recommendations.read(input));
  server.handle(saveInputs, (input) => recommendations.saveInputs(input));
  const research = researchService({
    async recommendations(handle) { return (await recommendations.read({ handle })).profiles.find((entry) => entry.handle === handle) ?? null; },
    runRoot: recommendationRoot, economics, workload,
    async workspace(handle) {
      const entry = (await runtime.read()).find(({ config }) => config.handle === handle);
      return entry ? entry.worker.dashboard(entry.config).workspaceId : null;
    },
  });
  // Retention (#79): one cleanup per configured profile shortly after start, then daily. It never
  // calls the market and never rewrites the approval ledger.
  const retention = startRetention({ handles: async () => (await runtime.read()).map(({ config }) => config.handle) });
  const audit = auditService({
    known: async (handle) => (await runtime.read()).some(({ config }) => config.handle === handle),
    retention: (handle) => retention.last(handle),
  });
  /** Counts what an answer showed (a stale approval, a failure, a missing safeguard), then returns it unchanged. */
  const observed = async <T extends Parameters<typeof observedKinds>[0]>(handle: string, result: Promise<T>): Promise<T> => {
    const value = await result;
    await audit.observe(handle, observedKinds(value));
    return value;
  };
  server.handle(readAudit, (input) => audit.read(input));
  server.handle(startResearch, (input, { paseo }) => observed(input.handle, research.start(input, paseo)));
  server.handle(readResearchStatus, (input) => research.status(input));
  server.handle(resumeResearch, (input, { paseo }) => observed(input.handle, research.resume(input, paseo)));
  server.handle(readResearchBudget, ({ handle }) => research.readBudget(handle));
  server.handle(saveResearchBudget, ({ handle, remainingPreAwardBudget }) => research.saveBudget(handle, remainingPreAwardBudget));
  // Approval preparation and recording read one job with GET and write plugin-data only; they never post.
  const approval = approvalService({
    async profile(handle) {
      const entry = (await runtime.read()).find(({ config }) => config.handle === handle);
      return entry ? {
        binding: () => entry.worker.binding(),
        market: async () => new MarketClient(await readToken(entry.config)),
        sameCredential: (market) => market instanceof MarketClient && entry.worker.sameCredential(market),
      } : null;
    },
    research: (handle, claimKey) => research.registered(handle, claimKey),
    inputs: (handle) => currentInputsOf(recommendationRoot(handle), economics),
  });
  server.handle(prepareApproval, (input) => approval.prepare(input));
  server.handle(approveApproval, (input) => observed(input.handle, approval.approve(input)));
  // The only market write path (#78). Off unless the host settings document "submission" names a
  // pilot job; a missing or unreadable document is off. Nothing here turns it on.
  const submissionState = server.registerSettings(submissionSettings);
  const submission = submissionService({
    gate: async () => writeGateOf(await submissionState.read()),
    async profile(handle) {
      const entry = (await runtime.read()).find(({ config }) => config.handle === handle);
      return entry ? {
        binding: () => entry.worker.binding(),
        market: async () => new MarketClient(await readToken(entry.config)),
        sameCredential: (market) => market instanceof MarketClient && entry.worker.sameCredential(market),
        workload: async () => workload(handle),
      } : null;
    },
    research: (handle, claimKey) => research.registered(handle, claimKey),
    // The operator inputs and rate settings now, for the stale, capacity and net-low checks (PR #80, S1).
    inputs: (handle) => currentInputsOf(recommendationRoot(handle), economics),
  });
  server.handle(submitBid, (input) => observed(input.handle, submission.submit(input)));
  server.handle(readBidAttempt, (input) => submission.attempt(input));
  return async () => {
    // The webhook goes first so it accepts no new request; a handler still running then gets PollerStopped
    // instead of writing state, and runtime.stop() waits for the write in progress.
    await webhook.stop();
    recommendations.stop();
    await retention.stop();
    await submission.stop();
    await runtime.stop();
  };
}
