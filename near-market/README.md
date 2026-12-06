# NEAR Market worker

A trusted Paseo plugin that polls assignments and, when enabled, receives signed market webhooks, without calling an LLM on polling or submission retries. The default interval is 300 seconds; Codex and mode `auto` are defaults.

Open NEAR Market from the sidebar header row (Store icon; its badge shows the worker phase), the Command Center, or Settings. Any of these, the sidebar row included, provides the SDK host connection after daemon startup. Settings contain the handle, Bitwarden folder (default `env/near_market/illuwa-soft`) and item name, provider, optional model, mode and polling interval. An empty model resolves the provider's selectable default before any assignment intent is written; unavailable defaults stop the poll and send a notification. Tokens stay in the host's unlocked `rbw` vault, never in client settings.

State lives in `$PASEO_HOME/plugin-data/near-market/state.json`. Writes use an exclusive directory lock, file fsync, atomic rename and directory fsync. Interrupted intents and failed agent creation become `uncertain`; they never recreate an agent automatically. Competition assignments are blocked.

## Rework and redo

A submitted assignment that the market lists `in_progress` again with a deliverable URL starts the next round. With `submittedAt` set, the buyer requested changes: the buyer's messages after that submission (every sender other than the assignment's `workerAgentId`; a Test run uses one account for both sides) are read from the full assignment thread and sent, marked as untrusted data, to the existing worker agent as a follow-up with the previous deliverable. With `submittedAt` null, a dispute ordered a redo of the original brief, and a notification is sent. An assignment with a deliverable URL that state does not know gets a per-round agent (idempotency key `near-market:<id>:r<N>`); competitions stay blocked. Round 1 writes `deliverables/<id>.md` and later rounds `deliverables/<id>.r<N>.md`, so an earlier round's file is never resubmitted. A submitted row reopens only when the market's `updatedAt` is later than the time this host submitted, so a listing older than that submission is ignored. A follow-up interrupted after its intent was saved becomes `uncertain` and is never resent. After 3 rework rounds (redos included) the next request blocks the assignment and notifies. Assignments blocked as rework by an earlier version stay blocked.

## Recovery

Stop the plugin before operator recovery. Inspect all daemon agent pages, including archived agents, for the exact `near-market.assignment` label. If any matching agent exists or the lookup fails, do not reset the row. If creation is proven not to have reached the daemon, back up state, acquire `state.lock`, remove only the confirmed uncertain row, then fsync and atomically replace state before releasing the lock. Reload and enable polling. The lock records its owner's pid; a lock whose owner process is gone, or that is older than 10 minutes (a pid can be reused), is reclaimed automatically, so stop the plugin before recovering by hand.

This plugin uses the SDK host supplied by RPC/lifecycle contexts instead of opening a second independently authenticated daemon client. The screen is required once after a restart when no agent hook has supplied a host.

## Webhook

The receiver is off by default. With **Webhook 수신 사용** on, it listens on `127.0.0.1:8787` only, at `/hooks/market.near.ai/{handle}`; turning it off closes the port. Exposing that path publicly (Cloudflare Tunnel) and registering the URL on the market are a separate step, and no Cloudflare changes are included here.

- The signing secret is read from `rbw` on every request: the item named in settings (default `NEAR_MARKET_WHSEC`), in the same Bitwarden folder as the token. A locked vault or missing item answers `503` and sends a notification; nothing is acknowledged unverified.
- `X-Market-Signature` must equal `sha256=` + hex HMAC-SHA256 of `"<X-Market-Timestamp>.<raw body>"`, compared in constant time, and the timestamp must be within ±300 seconds; otherwise `401`. An unknown handle is `404`, a body over 1 MiB `413`, malformed JSON `400`.
- An `X-Market-Delivery` already handled is acknowledged at once. Handled ids are kept in `state.json`, newest 500.
- `hire.created` re-reads the assignment from REST and runs the same processing as polling, under the same lock. It answers by what a market retry could still change, because 10 consecutive failures disable the webhook on the market's side:
  - `200` once the agent exists and the assignment was started.
  - `200` with one notification per assignment when the hire is in a state retries cannot change: blocked (competition, start rejected with 4xx), uncertain agent creation, or no longer in progress.
  - `202` when polling is on and can finish the hire later: no host connection yet, a broken model or token setting, or a start failure waiting out its backoff. The delivery is recorded as pending; the first host connection wakes polling, a delivery still pending after 10 minutes notifies, and one that polling settles as blocked or uncertain notifies once.
  - `5xx` only for a transient failure, such as the REST re-read failing or the assignment not listed yet, and `503` without a host while polling is off. `webhook.ping` answers `200`. `hire.changes_requested`, and `message.created` for an assignment in state, are recorded and wake polling at once, which decides on rework from REST; other events are only recorded.
- Failures notify once per new failure reason. The market disables a webhook after 10 consecutive failed attempts, so polling stays on.
