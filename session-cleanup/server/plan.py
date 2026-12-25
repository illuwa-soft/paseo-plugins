#!/usr/bin/env python3
"""Decide which Paseo agents the hourly cleanup archives or resumes.

Reads `paseo ls -g --background --json` on stdin and ~/.paseo/agents/*/*.json.
Prints tab-separated `archive|archive-workspace|resume <id> <reason> <title>` actions.

Rules:
1. Only AI-created agents can be archived: labels beginning software-factory.* or
   paseo-bots.*, a paseo.parent-agent-id or paseo.schedule-id label, title "Hub agent",
   or a first user message beginning "Hub execution:". Human-created agents are never
   archived, even if they are in the Done lane. Human replies do not change origin.
2. Archive AI agents only while idle or closed and at least 10 minutes after their
   latest createdAt, lastActivityAt or lastUserMessageAt. lastActivityAt may be touched
   in bulk by the daemon; such updates conservatively delay cleanup. Running/error
   agents are never archived. Whole workspaces are archived only by rule 5.
3. Never touch PASEO_AGENT_ID itself or an agent waiting for a human: unresolved
   persistence.metadata.asyncQuestions, or requiresAttention except "finished".
4. Preserve Factory usage-limit recovery: resume only the newest agent for each
   (kind, target) when its reset passed, at most MAX_ATTEMPTS times per agent and
   MAX_RESUMES agents per run, reviews before retros. Superseded errors and reviews
   with a retro remain untouched. The exceptions in rule 3 apply to resume too.
5. Archive empty workspaces (2026-12-07). Candidates are listed by
   `paseo workspace ls --json` (non-background), are not pinned, have no live agent
   or terminal, and are not the parent of another active workspace.
   W1: every recorded agent (archived included) has label/title AI origin from rule 1,
      and the newest agent stamp is at least WS_MIN_IDLE old. Directory workspaces
      only lose their sidebar entry.
   W2: a Paseo-owned worktree under config `worktrees.root` with no agent record at all,
      a clean tree, no commit missing from every remote, and HEAD commit and workspace
      updatedAt at least WORKTREE_MIN_AGE old. Archiving removes the worktree directory.
   Any failed lookup (workspace list, terminals, config, git) skips rule 5 or that
   workspace; it never counts as empty or clean. Rule 5 runs only with CLEANUP_WORKSPACES=1.

Policy pin-ttl (CLEANUP_POLICY=pin-ttl, 2026-12-07, enabled in run.sh) runs after rules 1-2
and replaces rule 5 with "keep only what a human pinned": it does not consult origin or labels.
- Agent: idle/closed, not PASEO_AGENT_ID, not waiting for a human (rule 3), not in a
  pinned workspace, newest createdAt/lastUserMessageAt >= PIN_TTL ago (lastActivityAt
  and updatedAt are ignored: the daemon bumps them without real activity).
- Workspace: listed, not pinned or background, no terminal, every live agent is being
  archived in this run, and every active child workspace is archived in this run too
  (children are emitted first). Its newest agent stamp (archived records included) and
  createdAt are >= PIN_TTL ago. Worktrees additionally need a clean tree and no commit
  missing from every remote; a dirty or unpushed worktree keeps its workspace.
Rule 4 (usage-limit resume) is unchanged.

Rule 6, AI errors (CLEANUP_AI_ERROR=1, 2026-12-25): an AI-created agent (rule 1) whose status is
error and whose only claim on a human is that error (requiresAttention with attentionReason
"error", no unresolved asyncQuestions) is archived once its newest createdAt/lastUserMessageAt is
CLEANUP_AI_ERROR_HOURS old. A usage-limit error is never archived: rule 4 owns it. PASEO_AGENT_ID
is never touched. It runs after rule 2, so pin-ttl sees the archived agents gone and can archive
their workspaces in the same run.

Workspace registry (2026-12-24). Pins, parents and creation times come from the file the
daemon writes: `~/.paseo/projects/workspaces.v2.json` since Paseo 0.22, and `workspaces.json`
only while that file is missing, because once the v2 file exists the daemon never reads or
writes the older one. A registry that is missing, unreadable or anything but a JSON array of
records is never read as empty (a Paseo that moved the registry to paseo.db leaves an object
there): pin-ttl exits 3 before printing an action, rule 5 is skipped, and explain lists no
workspace.

Plugin configuration (session-cleanup Paseo plugin, 2026-12-07). Every variable is optional and
an unset, empty, non-numeric or non-positive value keeps the production default, so the plain
invocation above prints exactly what the launchd run.sh printed:
- CLEANUP_AI_IDLE_MINUTES (10): the rule 2 idle threshold. CLEANUP_AI_IDLE=0 turns rule 2 off.
- CLEANUP_PIN_TTL_HOURS (24): the pin-ttl threshold for agents and workspaces.
- CLEANUP_RESUME=0 turns rule 4 (usage-limit resume) off.
- CLEANUP_RESUME_STATE: path of resume-state.json (default below).
- CLEANUP_EXPLAIN=1 prints one JSON document instead of TSV: the same ordered `actions` plus a
  keep/archive/resume verdict, reason code and age in hours for every live agent and every listed
  workspace. Reason codes name the first rule that kept the item.
- CLEANUP_AI_ERROR=1 turns rule 6 on; CLEANUP_AI_ERROR_HOURS (24) is its age threshold.
Reason strings carry the configured threshold (`ai-idle-10m`, `unpinned-idle-24h`, ...).

Unlabelled/renamed Hub origin is checked through `paseo logs --tail 100000 --json`.
A failed, malformed, empty or potentially truncated timeline cannot establish AI
origin and is left alone. No state is written by this planner.
"""

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from glob import glob
from pathlib import Path
from zoneinfo import ZoneInfo

def env_number(name, default):
    """Positive number from the environment, else `default`."""
    try:
        value = float(os.environ.get(name) or default)
    except ValueError:
        return default
    return value if value > 0 else default


def span(value, unit):
    return f"{value:g}{unit}"


STATE = Path(
    os.environ.get("CLEANUP_RESUME_STATE")
    or Path.home() / ".local/state/illuwa-bots/bot-session-cleanup/resume-state.json"
)
AI_IDLE_MINUTES = env_number("CLEANUP_AI_IDLE_MINUTES", 10)
PIN_TTL_HOURS = env_number("CLEANUP_PIN_TTL_HOURS", 24)
AI_IDLE_ENABLED = os.environ.get("CLEANUP_AI_IDLE", "1") != "0"
RESUME_ENABLED = os.environ.get("CLEANUP_RESUME", "1") != "0"
AI_ERROR_ENABLED = os.environ.get("CLEANUP_AI_ERROR") == "1"
AI_ERROR_HOURS = env_number("CLEANUP_AI_ERROR_HOURS", 24)
AI_ERROR_TTL = timedelta(hours=AI_ERROR_HOURS)
AI_ERROR_REASON = "ai-error-" + span(AI_ERROR_HOURS, "h")
EXPLAIN = os.environ.get("CLEANUP_EXPLAIN") == "1"
AI_MIN_IDLE = timedelta(minutes=AI_IDLE_MINUTES)
WS_MIN_IDLE = timedelta(hours=1)
WORKTREE_MIN_AGE = timedelta(hours=6)
PIN_TTL = timedelta(hours=PIN_TTL_HOURS)
AI_REASON = "ai-idle-" + span(AI_IDLE_MINUTES, "m")
PIN_AGENT_REASON = "unpinned-idle-" + span(PIN_TTL_HOURS, "h")
PIN_WS_REASON = "unpinned-empty-" + span(PIN_TTL_HOURS, "h")
# Explain mode: first rule that kept each id. Filled only by `keep`; never read by the planner.
WHY_AI, WHY_PIN, WHY_WS = {}, {}, {}


def keep(table, key, reason):
    table.setdefault(key, reason)
WORKSPACES_V2 = Path.home() / ".paseo/projects/workspaces.v2.json"
WORKSPACES_LEGACY = Path.home() / ".paseo/projects/workspaces.json"
CONFIG = Path.home() / ".paseo/config.json"
MAX_ATTEMPTS = 3
MAX_RESUMES = 3
KIND_ORDER = {"review": 0, "ticket": 1, "spec": 2, "retro": 3}
LIMIT_RE = re.compile(
    r"you've hit your [^\n]*limit|usage limit reached|usage_limit_exceeded|you're out of extra usage",
    re.I,
)
RESET_RE = re.compile(
    r"resets\s+(?:(?P<md>[A-Z][a-z]{2} \d{1,2}),?\s+)?(?P<h>\d{1,2})(?::(?P<m>\d{2}))?\s*(?P<ap>am|pm)\s*\((?P<tz>[^)]+)\)",
    re.I,
)


class RegistryError(ValueError):
    """The workspace registry cannot be read as a list of records.

    A ValueError on purpose: rule 5 and explain already skip a failed lookup, so they skip this
    one too. pin-ttl is the only caller that lets it out, to main, which exits 3 on it.
    """


def workspace_records():
    """Every record of the workspace registry, or RegistryError when it cannot be trusted.

    Paseo 0.22 moved the registry to `workspaces.v2.json` and from then on neither reads nor
    writes `workspaces.json`, even while the new file holds no records. So the older file is
    consulted only while the v2 one is missing, and a registry that is missing, unreadable or
    not a JSON array of records is an error rather than empty: read as empty it would plan
    every workspace as unpinned. A Paseo that moved the registry to paseo.db leaves an object
    at the v2 path.
    """
    for path in (WORKSPACES_V2, WORKSPACES_LEGACY):
        try:
            records = json.loads(path.read_text())
        except FileNotFoundError:
            continue
        except (OSError, ValueError) as error:
            raise RegistryError(f"{path} cannot be read") from error
        if not isinstance(records, list) or not all(isinstance(w, dict) for w in records):
            raise RegistryError(f"{path} is not a list of workspace records")
        return records
    raise RegistryError(f"no workspace registry at {WORKSPACES_V2} or {WORKSPACES_LEGACY}")


def ts(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None


def reset_passed(error, since, now):
    """True when the reset named in `error` comes after `since` and has passed."""
    m = RESET_RE.search(error or "")
    if not m:
        return False
    try:
        tz = ZoneInfo(m["tz"])
    except Exception:
        return False
    hour = int(m["h"]) % 12 + (12 if m["ap"].lower() == "pm" else 0)
    minute = int(m["m"] or 0)
    local = since.astimezone(tz)
    if m["md"]:
        day = datetime.strptime(f"{m['md']} {local.year}", "%b %d %Y")
        reset = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)
    else:
        reset = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if reset <= local:
            reset += timedelta(days=1)
    return now >= reset


def waiting_on_human(rec):
    questions = ((rec.get("persistence") or {}).get("metadata") or {}).get("asyncQuestions") or []
    if any(isinstance(q, dict) and "resolution" not in q for q in questions):
        return True
    return bool(rec.get("requiresAttention")) and rec.get("attentionReason") != "finished"


def failed_only(rec):
    """True when the agent's only claim on a human is its own error (rule 6)."""
    questions = ((rec.get("persistence") or {}).get("metadata") or {}).get("asyncQuestions") or []
    if any(isinstance(q, dict) and "resolution" not in q for q in questions):
        return False
    return not rec.get("requiresAttention") or rec.get("attentionReason") == "error"


def ai_created(aid, agent, rec):
    """Positive origin evidence only; unreadable timelines cannot authorize archive."""
    labels = {**(rec.get("labels") or {}), **(agent.get("labels") or {})}
    if any(k.startswith(("software-factory.", "paseo-bots.")) for k in labels):
        return True
    if any(k in labels for k in ("paseo.parent-agent-id", "paseo.schedule-id")):
        return True
    if agent.get("name") == "Hub agent" or rec.get("title") == "Hub agent":
        return True
    try:
        result = subprocess.run(
            ["paseo", "logs", aid, "--tail", "100000", "--json"],
            capture_output=True, text=True, timeout=30,
        )
        if result.returncode:
            return False
        log = json.loads(result.stdout)
        items = log["items"]
        if log.get("agentId") != aid or not isinstance(items, list) or len(items) >= 100000:
            return False
        for item in items:
            if item.get("type") == "user_message":
                return item.get("text", "").startswith("Hub execution:")
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.TimeoutExpired):
        return False
    return False


def labelled_ai(rec):
    """Rule 1 origin from labels/title only; archived agents are not re-read via logs."""
    labels = rec.get("labels") or {}
    if any(k.startswith(("software-factory.", "paseo-bots.")) for k in labels):
        return True
    if any(k in labels for k in ("paseo.parent-agent-id", "paseo.schedule-id")):
        return True
    return rec.get("title") == "Hub agent"


def paseo_json(*args):
    result = subprocess.run(["paseo", *args, "--json"], capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise ValueError(f"paseo {' '.join(args)} failed")
    return json.loads(result.stdout)


def worktree_settled(path, now):
    """Clean tree, every commit on some remote, HEAD commit old enough."""
    def git(*args):
        return subprocess.run(["git", "-C", path, *args], capture_output=True, text=True, timeout=30)
    try:
        status = git("status", "--porcelain")
        unpushed = git("rev-list", "--count", "HEAD", "--not", "--remotes")
        when = git("log", "-1", "--format=%cI")
    except (OSError, subprocess.TimeoutExpired):
        return False
    if status.returncode or status.stdout.strip():
        return False
    if unpushed.returncode or unpushed.stdout.strip() != "0":
        return False
    if when.returncode or not when.stdout.strip():
        return False
    return now - datetime.fromisoformat(when.stdout.strip()) >= WORKTREE_MIN_AGE


def empty_workspace_actions(live, all_records, now):
    """Rule 5 (W1/W2). Returns [] on any lookup failure."""
    try:
        listed = {w["workspaceId"] for w in paseo_json("workspace", "ls")}
        terminals = {t.get("workspaceId") for t in paseo_json("terminal", "ls", "--all")}
        items = workspace_records()
        root = os.path.realpath(json.loads(CONFIG.read_text())["worktrees"]["root"])
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        return []
    active = [w for w in items if not w.get("archivedAt")]
    parents = {w.get("parentWorkspaceId") for w in active if w.get("parentWorkspaceId")}
    busy = {a.get("workspaceId") for a in live.values()} | terminals
    by_ws = {}
    for rec in all_records:
        by_ws.setdefault(rec.get("workspaceId"), []).append(rec)

    actions = []
    for ws in active:
        wid = ws.get("workspaceId")
        if wid not in listed or wid in busy or wid in parents:
            continue
        if ws.get("pinnedAt") or ws.get("background"):
            continue
        name = ws.get("title") or ws.get("displayName") or ws.get("cwd") or ""
        recs = by_ws.get(wid, [])
        if recs:
            if not all(labelled_ai(r) for r in recs):
                continue
            stamps = [ts(r.get(k)) for r in recs for k in ("createdAt", "lastActivityAt", "lastUserMessageAt")]
            stamps = [s for s in stamps if s]
            if stamps and now - max(stamps) >= WS_MIN_IDLE:
                actions.append(("archive-workspace", wid, "w1-ai-empty", name))
            continue
        tree = ws.get("worktreeRoot") or ""
        updated = ts(ws.get("updatedAt")) or ts(ws.get("createdAt"))
        if (
            ws.get("kind") == "worktree"
            and ws.get("isPaseoOwnedWorktree")
            and tree
            and os.path.realpath(tree).startswith(root + os.sep)
            and updated
            and now - updated >= WORKTREE_MIN_AGE
            and worktree_settled(tree, now)
        ):
            actions.append(("archive-workspace", wid, "w2-orphan-worktree", name))
    return actions


def worktree_safe(path):
    """Clean tree and every commit present on some remote (age is checked by the caller)."""
    def git(*args):
        return subprocess.run(["git", "-C", path, *args], capture_output=True, text=True, timeout=30)
    try:
        status = git("status", "--porcelain")
        unpushed = git("rev-list", "--count", "HEAD", "--not", "--remotes")
    except (OSError, subprocess.TimeoutExpired):
        return False
    return (
        status.returncode == 0 and not status.stdout.strip()
        and unpushed.returncode == 0 and unpushed.stdout.strip() == "0"
    )


def pin_ttl_actions(live, records, all_records, now, self_id, already=()):
    """Policy pin-ttl. Returns (agent_actions, workspace_actions), or None on a lookup failure.

    Raises RegistryError when the workspace registry cannot be trusted; main exits 3 on it.
    """
    try:
        listed = {w["workspaceId"] for w in paseo_json("workspace", "ls")}
        terminals = {t.get("workspaceId") for t in paseo_json("terminal", "ls", "--all")}
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        return None
    items = workspace_records()
    active = {w.get("workspaceId"): w for w in items if not w.get("archivedAt")}
    pinned = {wid for wid, w in active.items() if w.get("pinnedAt")}

    def newest(recs):
        # lastActivityAt and updatedAt are bumped by the daemon without real work.
        stamps = [ts(r.get(k)) for r in recs for k in ("createdAt", "lastUserMessageAt")]
        stamps = [s for s in stamps if s]
        return max(stamps) if stamps else None

    agent_actions, gone = [], set(already)
    for aid, agent in live.items():
        rec = records.get(aid, {})
        wid = agent.get("workspaceId") or rec.get("workspaceId")
        if aid in gone or aid == self_id or waiting_on_human(rec) or wid in pinned:
            if aid not in gone:
                keep(WHY_PIN, aid, "self" if aid == self_id else
                     "waiting-human" if waiting_on_human(rec) else "pinned")
            continue
        if agent.get("status") not in ("idle", "closed"):
            keep(WHY_PIN, aid, "status:" + str(agent.get("status")))
            continue
        last = newest([rec])
        if last and now - last >= PIN_TTL:
            agent_actions.append(("archive", aid, PIN_AGENT_REASON, agent.get("name") or ""))
            gone.add(aid)
        else:
            keep(WHY_PIN, aid, "ttl-not-reached")

    remaining = {
        agent.get("workspaceId") or records.get(aid, {}).get("workspaceId")
        for aid, agent in live.items() if aid not in gone
    }
    by_ws = {}
    for rec in all_records:
        by_ws.setdefault(rec.get("workspaceId"), []).append(rec)
    children = {}
    for wid, w in active.items():
        if w.get("parentWorkspaceId"):
            children.setdefault(w["parentWorkspaceId"], []).append(wid)

    eligible = {}
    for wid, ws in active.items():
        if wid not in listed or wid in pinned or ws.get("background"):
            keep(WHY_WS, wid, "not-listed" if wid not in listed else
                 "pinned" if wid in pinned else "background")
            continue
        if wid in terminals or wid in remaining:
            keep(WHY_WS, wid, "terminal" if wid in terminals else "live-agent")
            continue
        stamps = [s for s in (newest(by_ws.get(wid, [])), ts(ws.get("createdAt"))) if s]
        if not stamps or now - max(stamps) < PIN_TTL:
            keep(WHY_WS, wid, "ttl-not-reached")
            continue
        if ws.get("kind") == "worktree":
            tree = ws.get("worktreeRoot") or ws.get("cwd") or ""
            if not tree or not worktree_safe(tree):
                keep(WHY_WS, wid, "worktree-unsafe")
                continue
        eligible[wid] = ws

    # A parent qualifies only when all its active children go in the same run.
    changed = True
    while changed:
        changed = False
        for wid in list(eligible):
            if any(c not in eligible for c in children.get(wid, [])):
                del eligible[wid]
                keep(WHY_WS, wid, "child-kept")
                changed = True

    def depth(wid):
        d, cur = 0, active.get(wid, {}).get("parentWorkspaceId")
        while cur in active and d < 20:
            d, cur = d + 1, active[cur].get("parentWorkspaceId")
        return d

    ws_actions = []
    for wid in sorted(eligible, key=depth, reverse=True):
        ws = eligible[wid]
        name = ws.get("title") or ws.get("displayName") or ws.get("cwd") or ""
        ws_actions.append(("archive-workspace", wid, PIN_WS_REASON, name))
    return agent_actions, ws_actions


def main():
    now = datetime.now(timezone.utc)
    live = {a["id"]: a for a in json.load(sys.stdin)}
    records = {}
    all_records = []
    for f in glob(os.path.expanduser("~/.paseo/agents/*/*.json")):
        try:
            with open(f) as stream:
                d = json.load(stream)
        except (OSError, ValueError):
            continue
        all_records.append(d)
        if d.get("id") in live:
            records[d["id"]] = d
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    actions = []
    self_id = os.environ.get("PASEO_AGENT_ID")

    pin_ttl = os.environ.get("CLEANUP_POLICY") == "pin-ttl"
    workspace_actions = []
    # The AI 10-minute rule runs under every policy; pin-ttl adds the 24h sweep on top.
    for aid, agent in live.items():
        rec = records.get(aid, {})
        if not AI_IDLE_ENABLED:
            keep(WHY_AI, aid, "ai-idle-off")
            continue
        if aid == self_id or waiting_on_human(rec):
            keep(WHY_AI, aid, "self" if aid == self_id else "waiting-human")
            continue
        if agent.get("status") not in ("idle", "closed"):
            keep(WHY_AI, aid, "status:" + str(agent.get("status")))
            continue
        stamps = [ts(rec.get(k)) for k in ("createdAt", "lastActivityAt", "lastUserMessageAt")]
        stamps = [stamp for stamp in stamps if stamp]
        if not stamps or now - max(stamps) < AI_MIN_IDLE:
            keep(WHY_AI, aid, "ai-idle-not-reached")
            continue
        if ai_created(aid, agent, rec):
            actions.append(("archive", aid, AI_REASON, agent.get("name") or ""))
        else:
            keep(WHY_AI, aid, "human-origin")
    # Rule 6: AI agents that failed and were left in the error state.
    for aid, agent in live.items() if AI_ERROR_ENABLED else ():
        rec = records.get(aid, {})
        if aid == self_id or agent.get("status") != "error" or not failed_only(rec):
            continue
        if LIMIT_RE.search(rec.get("lastError") or ""):
            continue
        stamps = [ts(rec.get(k)) for k in ("createdAt", "lastUserMessageAt")]
        stamps = [stamp for stamp in stamps if stamp]
        if not stamps or now - max(stamps) < AI_ERROR_TTL:
            continue
        if ai_created(aid, agent, rec):
            actions.append(("archive", aid, AI_ERROR_REASON, agent.get("name") or ""))
    if pin_ttl:
        try:
            planned = pin_ttl_actions(live, records, all_records, now, self_id, {a[1] for a in actions})
        except RegistryError as error:
            # Nothing is printed below, so nothing is archived in this run.
            print(f"pin-ttl: {error}", file=sys.stderr)
            sys.exit(3)
        if planned is None:
            print("pin-ttl: workspace/terminal lookup failed", file=sys.stderr)
            sys.exit(3)
        actions.extend(planned[0])
        workspace_actions = planned[1]

    # Retain Factory grouping and the existing newest-only usage-limit recovery.
    groups = {}
    for aid, agent in live.items() if RESUME_ENABLED else ():
        labels = agent.get("labels") or {}
        kind, target = labels.get("software-factory.kind"), labels.get("software-factory.target")
        if kind and target and aid in records:
            groups.setdefault((kind, target), []).append(aid)
    retro_targets = {target for kind, target in groups if kind == "retro"}
    resumes = []
    for (kind, target), ids in groups.items():
        aid = max(ids, key=lambda i: records[i]["createdAt"])
        rec = records[aid]
        if aid == self_id or waiting_on_human(rec) or live[aid].get("status") != "error":
            continue
        if kind == "review" and target in retro_targets:
            continue
        err = rec.get("lastError") or ""
        tried = state.get(aid, {})
        since = ts(tried.get("lastResumeAt")) or ts(rec["createdAt"])
        if (
            LIMIT_RE.search(err)
            and tried.get("attempts", 0) < MAX_ATTEMPTS
            and reset_passed(err, since, now)
        ):
            resumes.append((KIND_ORDER.get(kind, 9), rec["createdAt"], aid))
    for _, _, aid in sorted(resumes)[:MAX_RESUMES]:
        actions.append(("resume", aid, "usage-limit-reset", live[aid].get("name") or ""))
    if pin_ttl:
        actions.extend(workspace_actions)
    elif os.environ.get("CLEANUP_WORKSPACES") == "1":
        actions.extend(empty_workspace_actions(live, all_records, now))
    if EXPLAIN:
        print(json.dumps(explain(now, live, records, all_records, actions, pin_ttl), ensure_ascii=False))
        return
    for action in actions:
        print("\t".join(action))


def explain(now, live, records, all_records, actions, pin_ttl):
    """Verdict, reason and age for every live agent and listed workspace (CLEANUP_EXPLAIN=1)."""
    try:
        listed = paseo_json("workspace", "ls")
        items = workspace_records()
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        listed, items = [], []
    meta = {w.get("workspaceId"): w for w in items}
    acted = {a[1]: a for a in actions}

    def hours(recs, *extra):
        stamps = [ts(r.get(k)) for r in recs for k in ("createdAt", "lastUserMessageAt")]
        stamps = [s for s in stamps + [ts(e) for e in extra if e] if s]
        return round((now - max(stamps)).total_seconds() / 3600, 2) if stamps else None

    def verdict(item_id, kept):
        if item_id in acted:
            act = acted[item_id]
            return ("resume" if act[0] == "resume" else "archive"), act[2]
        return "keep", kept

    agents = []
    for aid, agent in live.items():
        rec = records.get(aid, {})
        result, reason = verdict(aid, WHY_PIN.get(aid) or WHY_AI.get(aid) or "no-rule")
        agents.append({
            "id": aid,
            "name": agent.get("name") or rec.get("title") or "",
            "workspaceId": agent.get("workspaceId") or rec.get("workspaceId"),
            "status": agent.get("status"),
            "result": result,
            "reason": reason,
            "hours": hours([rec]),
        })
    by_ws = {}
    for rec in all_records:
        by_ws.setdefault(rec.get("workspaceId"), []).append(rec)
    workspaces = []
    for row in listed:
        wid = row.get("workspaceId")
        ws = meta.get(wid, {})
        result, reason = verdict(wid, WHY_WS.get(wid) or ("pin-ttl-off" if not pin_ttl else "no-rule"))
        workspaces.append({
            "id": wid,
            "name": row.get("name") or ws.get("title") or ws.get("displayName") or "",
            "project": row.get("project") or "",
            "parentWorkspaceId": ws.get("parentWorkspaceId"),
            "kind": ws.get("kind") or row.get("isolation"),
            "pinned": bool(ws.get("pinnedAt")),
            "background": bool(ws.get("background") or row.get("background")),
            "result": result,
            "reason": reason,
            "hours": hours(by_ws.get(wid, []), ws.get("createdAt")),
        })
    return {
        "generatedAt": now.isoformat(),
        "selfId": os.environ.get("PASEO_AGENT_ID"),
        "thresholds": {
            "aiIdleMinutes": AI_IDLE_MINUTES if AI_IDLE_ENABLED else None,
            "pinTtlHours": PIN_TTL_HOURS if pin_ttl else None,
            "resume": RESUME_ENABLED,
            "aiErrorHours": AI_ERROR_HOURS if AI_ERROR_ENABLED else None,
        },
        "actions": [dict(zip(("action", "id", "reason", "name"), a)) for a in actions],
        "agents": agents,
        "workspaces": workspaces,
    }


if __name__ == "__main__":
    main()
