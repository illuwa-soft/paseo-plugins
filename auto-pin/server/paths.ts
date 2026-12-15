import { homedir } from "node:os";
import { join } from "node:path";

/** The plugin's own file, `backfill.json`, lives under the daemon's plugin-data. */
export const dataDir = () =>
  join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "auto-pin");
