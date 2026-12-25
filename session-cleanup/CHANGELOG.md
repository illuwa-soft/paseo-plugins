# Changelog

## [0.1.3]

- New rule, on by default: an agent a bot, Factory or Hub made that stopped in the error state is
  archived once it is 24 hours old (settings: "AI가 만든 오류 에이전트 보관", threshold in hours).
  Such agents used to stay forever, because the error marks them as needing attention and the
  planner read that as waiting for a human; their workspaces stayed with them. Usage-limit errors,
  which the resume rule owns, agents with an unanswered question and human-made agents are kept.

## [0.1.2]

- Reads pins, parents and creation times from `~/.paseo/projects/workspaces.v2.json`, the
  registry Paseo 0.22 writes, and from `workspaces.json` only where the v2 file does not exist.
  The planner had kept reading the older file, which Paseo 0.22 and newer never update: workspaces
  created since the upgrade were never archived, and workspaces pinned since then were not
  protected.
- While TTL archive is on, stops with an error and archives nothing when the registry is missing,
  unreadable or not a list of records. A Paseo that moves the registry into `paseo.db` leaves an
  object at that path, which would otherwise read as an empty registry with nothing pinned. With
  TTL archive off the run goes on and the preview lists no workspace.

## [0.1.1]

- Display name is now "Paseo 세션 정리" in the sidebar, screen header, settings tab and plugin list.
  The plugin id `session-cleanup` and its stored settings are unchanged.

## [0.1.0]

- First version: scheduled planner (vendored `plan.py`), preview tree screen, settings, run history,
  TTL badge on workspace rows.
