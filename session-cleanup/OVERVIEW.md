# Session cleanup

Archives idle Paseo agents and empty workspaces on a schedule, and shows a tree of what the next
run would archive or keep, and why.

## How it works

The daemon side runs a planner every hour on the hour (or every N minutes). The planner reads the
live agent list, the agent records under `~/.paseo/agents`, the workspace registry
(`~/.paseo/projects/workspaces.v2.json`, or `workspaces.json` while that file does not exist), the
workspace and terminal lists, and `git status` of worktrees. It decides:

- AI-created agents (bot, Factory and Hub labels or a Hub first prompt) that are idle past the AI
  idle threshold (default 10 minutes) are archived.
- AI-created agents that stopped in an error, and whose only attention reason is that error, are
  archived once their creation or last user message is older than the AI error threshold (default
  24 hours), inside a pinned workspace too. Usage-limit errors are left to the resume rule.
- Agents outside a pinned workspace that are idle and whose creation or last user message is older
  than the TTL (default 24 hours) are archived. Daemon-bumped `lastActivityAt` and `updatedAt` do
  not count as activity.
- Workspaces that are not pinned, have no terminal and no remaining agent, are older than the TTL,
  and whose children are all archived in the same run are archived, children first. A worktree must
  be clean and fully pushed.
- Factory agents stopped by a usage limit are resumed after the limit resets (3 tries per agent,
  3 agents per run).

Agents waiting on a human (except the AI error case above), running agents, the current session,
terminals, background workspaces, dirty or unpushed worktrees and pinned workspaces are always kept.

## Setup

Requires Paseo 0.18 or newer on macOS or Linux with `python3` on the daemon's PATH. The plugin
starts in preview mode: scheduled runs only record the plan. Switch to execute mode in
Settings → Plugins → Paseo 세션 정리 when the preview looks right.

## Settings

- Mode: preview (record only) or execute (archive and resume).
- TTL archive on or off, and its hours.
- AI idle archive on or off, and its minutes.
- AI error archive on or off, and its hours.
- Usage-limit resume on or off.
- Run interval in minutes; 60 runs at the top of each hour.

## Data and limits

Run history (the last 200 runs) is kept in the plugin's data directory. A lock directory, the
resume counters and the Markdown report of each executed run live in
`~/.local/state/illuwa-bots/bot-session-cleanup`, shared with the earlier launchd script so the two
never archive at once (preview runs do not take the lock). Nothing is sent off the machine. Archiving a Paseo-owned worktree workspace
removes its worktree directory.

While TTL archive is on, the planner stops with an error and archives nothing when the workspace
registry is missing or is not a list of records; with TTL archive off, the run goes on and the
preview lists no workspace. A Paseo that moves the registry into `paseo.db` leaves an object at
that path, which this plugin does not read.
