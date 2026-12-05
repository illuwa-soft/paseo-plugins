# Changelog

## [0.2.0]

- Receive signed market webhooks on `127.0.0.1:8787` behind a new off-by-default switch: HMAC-SHA256 and ±300 s timestamp checks, delivery-id dedupe, and `hire.created` acknowledged only after the polling path has created and started the agent.
- Read the webhook signing secret from a configurable Bitwarden item per request and fail closed with a notification when it is unavailable.

## [0.1.2]

- Add a NEAR Market row to the sidebar header that opens the market screen and shows the worker phase as a badge.

## [0.1.1]

- Show a loading message while settings load, and Korean labels for worker and assignment phases.

## [0.1.0]

- Poll assignments with durable dispatch intent, uncertain recovery protection, and submission backoff.
- Configure credentials by Bitwarden item name and inspect worker status without exposing secrets.
