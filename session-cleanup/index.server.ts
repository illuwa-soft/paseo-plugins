import type { PluginServerContext } from "@getpaseo/plugin/server";
import { historyRpc, previewRpc, runNowRpc } from "./shared/contracts";
import { cleanupSettings, DEFAULT_SETTINGS } from "./shared/settings";
import { createScheduler } from "./server/scheduler";
import { createService, settingsOrDefault } from "./server/service";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(cleanupSettings);
  const readSettings = async () => settingsOrDefault(await settings.read());
  const service = createService({ readSettings });
  const scheduler = createScheduler({
    intervalMinutes: async () => (await service.settings()).intervalMinutes,
    fallbackMinutes: DEFAULT_SETTINGS.intervalMinutes,
    tick: async () => {
      const entry = await service.run("schedule");
      console.log(
        `[session-cleanup] scheduled ${entry.mode} run: ${entry.outcome}, ${entry.actions.length} action(s)`,
      );
    },
  });

  server.handle(previewRpc, ({ refresh }) => service.preview(refresh));
  server.handle(runNowRpc, () => service.run("manual"));
  server.handle(historyRpc, async ({ limit }) => {
    const next = scheduler.nextRunAt();
    return {
      entries: await service.history(limit),
      nextRunAt: next === null ? null : new Date(next).toISOString(),
      running: service.isRunning(),
      mode: (await service.settings()).mode,
    };
  });

  const unsubscribe = settings.subscribe(() => {
    scheduler.rearm().catch((error) => console.error(`[session-cleanup] re-arm failed: ${String(error)}`));
  });
  void scheduler.rearm().then(() => {
    const next = scheduler.nextRunAt();
    console.log(`[session-cleanup] next run ${next === null ? "-" : new Date(next).toISOString()}`);
  });

  return async () => {
    scheduler.stop();
    await unsubscribe();
  };
}
