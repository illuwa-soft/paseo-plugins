import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type ProviderConfig = { extends?: string | null };

function readProviders(): Record<string, ProviderConfig> {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  try {
    const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    return config?.agents?.providers ?? {};
  } catch {
    return {};
  }
}

/** Resolve a custom provider (e.g. claude-wayfinder) to its built-in base via `extends`. */
export function baseProvider(provider: string): string {
  const providers = readProviders();
  const seen = new Set<string>();
  let current = provider;
  while (!seen.has(current)) {
    seen.add(current);
    const parent = providers[current]?.extends;
    if (!parent) return current;
    current = parent;
  }
  return current;
}
