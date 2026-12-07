# factory-map

A read-only map of the SW factory installed on this host (illuwa-soft/paseo-plugins#82). Stage one
(#97) shows the installed symlinks and where they drift; stage two (#98) is a second tab comparing
the Hub triggers in `illuwa-soft/paseo-hub` with the ones the running Hub has.

- **The plugin never computes an expected target.** It runs the paseo-host installer's plan,
  `python3 ~/.local/share/paseo-host/agents/harness/install_plan.py --json`, and shows what that
  prints (`install-plan/v1`, contract in illuwa-soft/paseo-host#395). A rule about which path should
  point where belongs in that installer, never here; otherwise the map is wrong the day the
  installer changes.
- **Read-only.** Only `server/host-files.ts` imports `fs`, and the only write calls it makes are
  `mkdtemp` and `rm`: a scratch directory under the OS temp directory for the Hub export, removed
  whether the export succeeded or not. It reads YAML only from a live scratch directory and answers
  "does this path exist" with `stat`, never by opening the file. No other server module imports
  `fs` or calls a write, delete, rename or link API. `server/read-only.test.ts` checks all of this
  statically, and `server/triggers.test.ts` checks the scratch directory is gone after every outcome.
  The other side effects are starting `python3`, `gh` and `paseo`; the plan script is read-only by
  its contract.
- **The RPC carries the plan and nothing else.** `shared/contracts.ts` declares every field the
  screen reads; zod drops any other key, so a plan that grows a field cannot leak it to the client.
  On failure the response carries the failure kind and stderr (cut to the last 2,000 characters),
  never stdout. `server/plan.test.ts` pins both with marker strings.
- A plan whose `schema` is not `install-plan/v1` is an error, not a best-effort render. Adding v2
  means a new schema here, not loosening the literal.
- The plan is read from the user's real home even when the plugin runs under a throwaway
  `--home` daemon: `PASEO_HOME` moves Paseo's files, not `HOME`. That is how a candidate is checked
  against the real installation without touching the real daemon.

## Hub triggers

- **Two sides, never one.** The repository side is the default branch's `.paseo/triggers/*.yml`,
  read with one `gh api graphql` call so every file comes from one commit. The running side is
  `paseo hub export --hub https://paseo-hub.illuwa.click <scratch dir> --json`; the CLI's `--json`
  prints only a summary (`exported`, `unchanged`), so the YAML is read from the directory and the
  file count is checked against that summary. Drift is judged only when both sides were read;
  otherwise every row would look one-sided.
- **Credentials stay with the CLI.** `paseo` reads its own stored login. This plugin never passes
  `--api-key`, never names `~/.paseo/hub-credentials.json` or `PASEO_HUB_API_KEY`, and never logs.
  `server/triggers.test.ts` pins that with marker strings in the environment, the YAML, the CLI's
  stdout, and a failing command.
- **The prompt does not cross the RPC.** A trigger is reduced to `TriggerView` (enabled, event
  names, every leaf under each event, agent, repositories, the prompt's heading lines) on the
  server. The prompt text stays there; only the `~/` paths of triggers the Hub has enabled leave it,
  as `~/…` with whether they exist under the real `HOME`.
- **Values, not text, are compared.** Key order and quoting do not count, so a re-export that
  reorders keys is not drift. Drift is judged on each field's comparison key (sorted-key JSON of
  the parsed value), never on the printed view: `true` and `"true"`, or `["a, b"]` and
  `["a", "b"]`, print alike but differ.
- **`yaml` is a runtime dependency**, the one exception to "every dependency is a devDependency".
  Neither Node nor the host provides a YAML parser, and this plugin is `private` and installed from
  a directory, so the root rule's reason (an npm install downloading it onto every daemon) does not
  apply. A YAML error is reported by file name, code and position, never with the source around it.
