import type { PluginServerContext } from "@getpaseo/plugin/server";
import { commandRunner } from "./server/command";
import { createPresets, installedDirectory } from "./server/presets";
import { listProfiles } from "./server/profiles";
import { previewRpc, profilesRpc, sessionsRpc, statusRpc, switchRpc } from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const run = commandRunner(120_000);
  const presets = createPresets({ run, pluginDirectory: () => installedDirectory(run) });
  server.handle(statusRpc, () => presets.status());
  server.handle(previewRpc, ({ preset }) => presets.preview(preset));
  server.handle(switchRpc, ({ preset, fingerprint }) => presets.switchTo(preset, fingerprint));
  server.handle(sessionsRpc, ({ preset }) => presets.sessions(preset));
  server.handle(profilesRpc, (_input, { paseo }) => listProfiles(paseo));
  return () => {};
}
