import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readStatus } from "./shared/contracts";
import { readSigningSecret } from "./server/market-client";
import { startPoller } from "./server/poller";
import { startWebhook } from "./server/webhook";

export default function contribute(server: PluginServerContext) {
  const worker = startPoller(server);
  const webhook = startWebhook({ settings: worker.settings, notifications: server.notifications, deliver: worker.deliver, readSecret: readSigningSecret, announce: worker.announce });
  server.handle(readStatus, async (_input, { paseo }) => {
    worker.remember(paseo);
    return { ...worker.status(), webhook: webhook.status() };
  });
  return async () => {
    worker.stop();
    await webhook.stop();
  };
}
