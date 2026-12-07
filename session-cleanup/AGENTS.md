# session-cleanup

Takes over the hourly `bot-session-cleanup` launchd job (`run.sh` + `plan.py` in
`~/.local/share/illuwa-bots/bot-session-cleanup`).

- `server/plan.py` is that planner, vendored. With no `CLEANUP_*` settings variables it prints
  byte-for-byte what the launchd copy printed; keep it that way. Settings reach it only through
  environment variables (see its docstring). Never move a rule into TypeScript without proving the
  dry-run output matches on the same input.
- The server bundle is evaluated without a file location, so the planner travels as a string:
  after editing `plan.py`, run `npm run sync-plan`. `server/plan.test.ts` fails when they differ.
- The lock is `~/.local/state/illuwa-bots/bot-session-cleanup/run.lock` — the one `run.sh`
  takes — so the plugin and the old job never run together. Do not move it.
- Preview mode must never call `paseo archive`, `paseo workspace archive` or `paseo send`.
  `server/service.test.ts` pins that.
- `lastActivityAt` and `updatedAt` stay out of the TTL stamp: the daemon bumps them without work.
