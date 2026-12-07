import { homedir } from "node:os";
import { join } from "node:path";

/** The plugin's own files: run history and the planner written out from the bundle. */
export const dataDir = () =>
  join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "session-cleanup");

/**
 * The directory the launchd run.sh writes to. The lock, resume-state.json and the Markdown
 * reports stay here so the plugin and the old job share one lock and one resume budget.
 */
export const legacyStateDir = () => join(homedir(), ".local/state/illuwa-bots/bot-session-cleanup");

export const lockPath = () => join(legacyStateDir(), "run.lock");

/** run.sh prepends these; the daemon's PATH may lack them when it was started by launchd. */
export function commandEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const path = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"), process.env.PATH ?? ""]
    .filter(Boolean)
    .join(":");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: path };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}
