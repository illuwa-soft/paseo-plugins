import type { PluginServerContext } from "@getpaseo/plugin/server";

import { createService } from "./server/service";

export default function contribute(server: PluginServerContext) {
  const service = createService();

  // The server entry has no Paseo handle; the first hook that fires hands one over.
  const offBefore = server.addHook("agent.turn.before", async (_event, context) => {
    void service.startBackfill(context.paseo);
  });
  const offAfter = server.addHook("agent.turn.after", async (event, context) => {
    void service.startBackfill(context.paseo);
    try {
      const { agent } = event;
      const outcome = await service.onTurnEnded(context.paseo, agent);
      if (outcome === "pinned") console.log(`[auto-pin] pinned workspace of agent ${agent.id}`); // mutation-ignore: log text is not behavior
    // mutation-ignore: the block only logs; swallowing the failure is what the catch itself does
    } catch (error) {
      console.error(`[auto-pin] turn check failed: ${String(error)}`); // mutation-ignore: log text is not behavior
    }
  });

  return () => {
    offBefore();
    offAfter();
  };
}
