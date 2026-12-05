import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readStatus } from "./shared/contracts";
import { startPoller } from "./server/poller";

export default function contribute(server: PluginServerContext) {
  const worker = startPoller(server);
  server.handle(readStatus, async (_input, { paseo }) => {
    worker.remember(paseo);
    return worker.status();
  });
  return () => worker.stop();
}
