# browser-only

Fork-only plugin. Never published to npm, so it has no `publish.yml` entry and its id stays
`paseo-browser-only` (the id it had before it moved here).

- `server/policy.ts` owns the injected text. `BROWSER_INSTRUCTION` goes to every provider;
  the guard sentence and `PASEO_BROWSER_ONLY=1` go only to providers whose `extends` chain ends at
  `claude` or `codex`, because only those two have `~/.agents/hooks/paseo_browser_guard.py`
  installed as a PreToolUse hook. Do not tell a provider it is guarded when it is not.
- The wording was approved by the user. Change it only with their approval, and keep the tests in
  `server/policy.test.ts` pointing at what the text has to promise, not at the exact sentence.
- `server/providers.ts` reads `$PASEO_HOME/config.json` on every session open so a provider added
  later is resolved without a reload.
- After a change, `paseo plugin reload paseo-browser-only`. Sessions already open keep the old text.
