# NEAR Market polling worker

A trusted Paseo plugin that polls assignments without calling an LLM on polling or submission retries. The default interval is 300 seconds; Codex and mode `auto` are defaults.

Open NEAR Market from the sidebar header row (Store icon; its badge shows the worker phase), the Command Center, or Settings. Any of these, the sidebar row included, provides the SDK host connection after daemon startup. Settings contain the handle, Bitwarden folder/item name, provider, optional model, mode and polling interval. An empty model resolves the provider's selectable default before any assignment intent is written; unavailable defaults stop the poll and send a notification. Tokens stay in the host's unlocked `rbw` vault, never in client settings.

State lives in `$PASEO_HOME/plugin-data/near-market/state.json`. Writes use an exclusive directory lock, file fsync, atomic rename and directory fsync. Interrupted intents and failed agent creation become `uncertain`; they never recreate an agent automatically. Competition and rework assignments are blocked in this first version.

## Recovery

Stop the plugin before operator recovery. Inspect all daemon agent pages, including archived agents, for the exact `near-market.assignment` label. If any matching agent exists or the lookup fails, do not reset the row. If creation is proven not to have reached the daemon, back up state, acquire `state.lock`, remove only the confirmed uncertain row, then fsync and atomically replace state before releasing the lock. Reload and enable polling. A stale lock also requires operator investigation; it is never stolen by elapsed time.

This first version uses the SDK host supplied by RPC/lifecycle contexts instead of opening a second independently authenticated daemon client. The screen is required once after a restart when no agent hook has supplied a host. No webhook or Cloudflare changes are included.
