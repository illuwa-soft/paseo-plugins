# Changelog

## [0.2.0]

- A "Hub 트리거" tab next to the install links: every trigger in `illuwa-soft/paseo-hub`'s
  `.paseo/triggers/*.yml` against the running Hub's `paseo hub export`, with `enabled` for both
  sides on every card and `on`, filters, agent, repositories and the prompt's heading outline
  compared field by field. A trigger on one side only, or any differing field, is drift and listed
  first. Each `~/` path in a prompt the Hub runs shows whether it exists on this host. The export
  lands in a scratch directory under the OS temp directory that is removed afterwards; credentials
  stay with the `paseo` CLI. Read-only.

## [0.1.0]

- First version: a "팩토리 지도" screen that runs paseo-host's `install_plan.py --json` and shows every
  installed link by owner, with expected and actual targets, the status counts, `source.head` and the
  run time. Every row that is not `ok` sits above every `ok` row, both halves grouped by owner.
  Read-only.
