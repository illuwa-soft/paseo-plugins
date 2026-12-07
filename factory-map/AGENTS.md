# factory-map

A read-only map of the SW factory installed on this host (illuwa-soft/paseo-plugins#82). Stage one
(#97) shows the installed symlinks and where they drift.

- **The plugin never computes an expected target.** It runs the paseo-host installer's plan,
  `python3 ~/.local/share/paseo-host/agents/harness/install_plan.py --json`, and shows what that
  prints (`install-plan/v1`, contract in illuwa-soft/paseo-host#395). A rule about which path should
  point where belongs in that installer, never here; otherwise the map is wrong the day the
  installer changes.
- **Read-only.** No server module imports `fs`, and none calls a write, delete, rename or link API.
  `server/read-only.test.ts` checks both statically. The only side effect is starting `python3`,
  and the plan script itself is read-only by its contract.
- **The RPC carries the plan and nothing else.** `shared/contracts.ts` declares every field the
  screen reads; zod drops any other key, so a plan that grows a field cannot leak it to the client.
  On failure the response carries the failure kind and stderr (cut to the last 2,000 characters),
  never stdout. `server/plan.test.ts` pins both with marker strings.
- A plan whose `schema` is not `install-plan/v1` is an error, not a best-effort render. Adding v2
  means a new schema here, not loosening the literal.
- The plan is read from the user's real home even when the plugin runs under a throwaway
  `--home` daemon: `PASEO_HOME` moves Paseo's files, not `HOME`. That is how a candidate is checked
  against the real installation without touching the real daemon.
