# Changelog

## [0.1.0]

- First version: a "팩토리 지도" screen that runs paseo-host's `install_plan.py --json` and shows every
  installed link by owner, with expected and actual targets, the status counts, `source.head` and the
  run time. Every row that is not `ok` sits above every `ok` row, both halves grouped by owner.
  Read-only.
