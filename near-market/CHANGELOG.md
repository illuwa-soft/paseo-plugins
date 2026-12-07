# Changelog

## [0.5.3]

- 플러그인이 멈추는 중에 온 webhook 요청에는 503으로 답하고, 실패 알림을 보내거나 실패 횟수를 세지 않습니다. 마켓이 재전송합니다.
- 제거한 프로필 여러 개를 동시에 멈춰, 프로필 수만큼 대기 시간이 늘지 않습니다.

## [0.5.2]

- 플러그인을 끄거나 다시 불러올 때 진행 중인 조회와 상태 저장이 끝날 때까지 최대 5초 기다립니다. 이전 인스턴스가 정리 뒤에 상태 파일을 쓰지 않습니다.

## [0.5.1]

- 입찰과 수주를 두 개의 압축 목록으로 분리하고, 목록별 필터와 8행 페이징을 제공합니다.
- 호스트와 프로필별로 탭·페이지를 복원하고, 프로필 상태를 한 줄로 요약합니다.
- 입찰은 공식 AgentBidView 계약으로 매핑하며 전체 상태와 페이지를 조회합니다.

## [0.5.0]

- 에이전트 프로필별로 연결 상태와 배정·입찰을 표시하고, 프로필별 또는 전체 조회를 즉시 요청할 수 있습니다.
- 잡별로 입찰 결과, 현재 상태, 진행 이력과 Paseo 세션·브라우저 버튼을 표시합니다.
- 재작업 또는 수정 요청이 중단되면 해당 회차의 재작업을 요청할 수 있습니다.
- 프로필별로 폴링, 웹훅 경로, 상태를 분리합니다. 기존 단일 프로필 설정과 상태 파일을 계속 읽습니다.

## [0.4.0]

- Show both channel states in a sidebar dot and show the webhook and polling URLs alongside their latest results and timestamps.
- Open an assignment's Paseo agent directly from its row when an agent has been assigned.

## [0.3.0]

- Handle change requests and dispute redos. A submitted assignment back in progress with a deliverable URL starts the next round: with `submittedAt` set it is a rework that sends the buyer's messages after the last submission, read from the assignment thread, up to 20 pages of 100 messages (any sender other than the assignment's `workerAgentId`, since both sides share an account in a Test run) and marked untrusted, to the existing worker agent as a follow-up; with `submittedAt` null it is a redo of the original brief and notifies the user. An assignment never seen before takes the same path through a per-round agent (`near-market:<id>:r<N>`); competitions stay blocked.
- Write each round to its own file (`<id>.md`, then `<id>.r<N>.md`) and post its start notice with a per-round `clientRequestId`, so an earlier round's file is never resubmitted. Rows saved without a round count as round 1. A round reopens only when the assignment's `updatedAt` is later than the market's own time of the last submission (from the submit response, else the listing it acted on, or the listing that confirms `submitted`), so a listing fetched before that submission cannot start another round. A missing timestamp on either side never keeps a row closed.
- Block an assignment and notify once a fourth buyer change request arrives. Dispute redos are always handled and do not count toward the cap of 3.
- Wake polling at once on `hire.changes_requested`, and on `message.created` for a known assignment, instead of only recording the delivery. With polling off, the webhook re-reads that assignment and processes it at once under the same lock, answering `5xx` so the market redelivers when processing backed off on a transient failure or a change request does not show as reopened in the listing yet.
- Keep a failed thread read inside its assignment, retrying after the usual backoff while the rest of the poll continues and notifying when a rejected read (4xx) blocks it, and continue without the previous deliverable when that file cannot be read.

## [0.2.4]

- Wake polling when an active assignment worker finishes a turn, coalescing nearby completion events instead of waiting for the next polling interval.

## [0.2.3]

- Identify the market account by handle so moving the Bitwarden folder or token item keeps polling and webhook deliveries working, including active assignments. Read existing composite account keys automatically while preserving assignment and delivery records; changing the handle still refuses the saved state.

## [0.2.2]

- Default the Bitwarden folder to `env/near_market/illuwa-soft`, where the token and webhook signing secret now live; the Bitwarden UI mangles folder names containing `.`. Saved settings keep their own folder value.

## [0.2.1]

- Reclaim a state lock left by a crashed process: the lock records its owner's pid, and a lock whose owner is gone, or that is older than 10 minutes, is taken over instead of failing every webhook request with `500`.
- Accept `hire.created` with `202` and keep it pending when the model or token setting is broken and polling is on, instead of answering `5xx` until a person fixes the setting. Polling processes the hire once the setting is fixed.
- Notify once per assignment when polling settles a pending webhook hire as blocked or uncertain, sharing the webhook's once-per-assignment notice.
- Build the webhook address and timestamp-window texts from the same constants the listener uses.

## [0.2.0]

- Receive signed market webhooks on `127.0.0.1:8787` behind a new off-by-default switch: HMAC-SHA256 and ±300 s timestamp checks, delivery-id dedupe, and `hire.created` handled through the polling path under the same lock. Only a transient failure answers `5xx`; a state no redelivery can change (blocked, uncertain, no longer in progress) answers `200` with one notification per assignment, and a hire polling can still finish (no host connection yet, start in backoff) answers `202` and stays pending, with a notification after 10 minutes.
- The first host connection seen by a lifecycle hook now wakes polling at once, and polling takes the state lock per assignment, so a webhook delivery never waits for a whole poll.
- Read the webhook signing secret from a configurable Bitwarden item per request and fail closed with a notification when it is unavailable.

## [0.1.2]

- Add a NEAR Market row to the sidebar header that opens the market screen and shows the worker phase as a badge.

## [0.1.1]

- Show a loading message while settings load, and Korean labels for worker and assignment phases.

## [0.1.0]

- Poll assignments with durable dispatch intent, uncertain recovery protection, and submission backoff.
- Configure credentials by Bitwarden item name and inspect worker status without exposing secrets.
