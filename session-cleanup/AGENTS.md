# session-cleanup

Takes over the hourly `bot-session-cleanup` launchd job (`run.sh` + `plan.py` in
`~/.local/share/illuwa-bots/bot-session-cleanup`).

- `server/plan.py` is that planner, vendored. With no `CLEANUP_*` settings variables and the same
  registry content it prints byte-for-byte what the launchd copy printed; keep it that way. It
  deliberately diverges in the registry it accepts (0.1.2, #122): it reads `workspaces.v2.json`
  first and `workspaces.json` only while that file is missing, takes only a JSON array of records
  (all Paseo has ever written there), and exits 3 when the registry is missing, unreadable or not
  that array. The launchd copy still reads `workspaces.json` alone, which Paseo has not written
  since 0.22: run against it, the copy archives the agents of workspaces pinned since, so keep the
  old job off. Settings reach it only through environment variables (see its docstring). Never
  move a rule into TypeScript without proving the dry-run output matches on the same input.
- The server bundle is evaluated without a file location, so the planner travels as a string:
  after editing `plan.py`, run `npm run sync-plan`. `server/plan.test.ts` fails when they differ.
- The lock is `~/.local/state/illuwa-bots/bot-session-cleanup/run.lock` — the one `run.sh`
  takes — so the plugin and the old job never archive together. Do not move it. Only execute-mode
  runs take it: a preview reads only and must never make `run.sh` skip a real cleanup.
- The lock is a plain `mkdir`, like `run.sh`. It is reclaimed only when its owner pid is dead, or,
  with no owner file (a `run.sh` lock), after 24 hours. A live owner is never stolen, reclaim runs
  under `run.lock.reclaim` and moves the old lock to a tombstone, and release removes only a lock
  whose owner token is ours. `server/lock.test.ts` pins all of it.
- The "current session" protection needs `PASEO_AGENT_ID`, which the plugin process does not have;
  it applies only when an agent runs `plan.py` itself. Do not claim otherwise in the UI.
- Preview mode must never call `paseo archive`, `paseo workspace archive` or `paseo send`.
  `server/service.test.ts` pins that.
- `lastActivityAt` and `updatedAt` stay out of the TTL stamp: the daemon bumps them without work.
