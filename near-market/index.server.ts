import type { PluginServerContext } from "@getpaseo/plugin/server";
import { openMarketWorkspace, queryProfiles, readDashboard, readStatus, startRework } from "./shared/contracts";
import type { Host } from "./server/agent";
import type { Config } from "./shared/contracts";
import { readSigningSecret } from "./server/market-client";
import { manageProfiles } from "./server/profiles";
import { startWebhook } from "./server/webhook";
import { readRecommendations } from "./shared/recommendation";
import { defaultDeps as recommendationDeps, startRecommendations } from "./server/recommend/service";
import { economicsSettings, saveInputs } from "./shared/economics";
import { workloadOf } from "./server/recommend/workload";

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
  const recommendations = startRecommendations(runtime.settings, {
    ...recommendationDeps, economics: server.registerSettings(economicsSettings),
    // The poller's last read of this key's bids and assignments; the recommendation side makes no market call for it.
    async workload(handle) {
      const entry = (await runtime.read()).find(({ config }) => config.handle === handle);
      return workloadOf(entry ? entry.worker.dashboard(entry.config) : null);
    },
  });
  server.handle(readRecommendations, (input) => recommendations.read(input));
  server.handle(saveInputs, (input) => recommendations.saveInputs(input));
  return async () => {
    recommendations.stop();
    await runtime.stop();
    await webhook.stop();
  };
}
