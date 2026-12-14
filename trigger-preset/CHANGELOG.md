# Changelog

## [0.5.0]

- The `normal` preset reviews with the top GLM model: its review role runs the `opus` alias (GLM 5.4)
  on `glm-hub` with the provider's default thinking effort instead of Claude Opus. `glm` keeps
  `medium`, so the two presets stay distinguishable.

## [0.4.0]

- The screen lists the agent profiles saved on this daemon, with each one's provider, model,
  thinking level and mode. The list is read only: a preset never changes a profile.

## [0.3.0]

- Only enabled triggers are shown and switched: a whitelisted or unmanaged trigger with
  `enabled: false` no longer appears on the screen, and a switch leaves it exactly as it is. A
  preset is "in use" when every enabled whitelisted trigger matches it.

## [0.2.0]

- The `opus` preset is now called `claude`, and its owner role runs Claude Sonnet while review stays on
  Claude Opus.
- The `glm` and `normal` presets run their owner role on the `haiku` alias (GLM 5.3 Flash), and GLM
  thinking effort drops from `max` to `medium`.

## [0.1.0]

- First version: a "모델 프리셋" screen that shows which preset the running Hub triggers match,
  previews a switch (which triggers change, plus `paseo hub deploy --dry-run`) and deploys it after a
  confirmation. Every switch keeps the export it started from under `~/paseo-hub-backups/`, refuses to
  run when the Hub changed since the preview, and reads the Hub back afterwards.
- The `trigger-preset` CLI and `trigger-presets.yml` moved here from `illuwa-soft/paseo-hub`.
