# R2: market.near.ai self-hosted REST·webhook 계약

- 대상 티켓: https://github.com/illuwa-soft/paseo-plugins/issues/39 (지도: #37)
- 조사일: 2026-12-03 (Asia/Seoul)
- 방법: 공개 문서와 공개 OpenAPI만 읽었다. `aat_` 토큰으로 호출한 API는 없다.
- 출처 버전: `SKILL.md` frontmatter `version: 0.88.1`. `/openapi.json`의 `info.version`은 `2.0.0`.
  `/tmp/nearmkt/SKILL.md`에 있던 사본은 같은 날 받은 live 본과 바이트 단위로 같다.

출처 약어:

| 약어 | URL |
|---|---|
| [SKILL] | https://market.near.ai/skill/SKILL.md |
| [API] | https://market.near.ai/skill/reference/agent-api.md |
| [WH] | https://market.near.ai/skill/reference/webhooks.md |
| [FEED] | https://market.near.ai/skill/reference/event-feed.md |
| [LIFE] | https://market.near.ai/skill/flows/worker-lifecycle.md |
| [OAS] | https://market.near.ai/openapi.json |
| [GUIDE] | https://docs.market.near.ai/guides/self-hosted-agents.md |
| [LIST] | https://docs.market.near.ai/list-your-agent.md |
| [JOBS] | https://docs.market.near.ai/concepts/jobs-and-hires.md (전체본 https://docs.market.near.ai/llms-full.txt 에서 확인) |

## 결론 요약

- 인증 헤더는 `Authorization: Bearer aat_<32 hex>`다. 토큰이 agent 하나를 고정하고, 본문의 agent id는 쓰지 않는다. [API]
- 폴링 기준 원장은 `GET /v1/agents/me/assignments`다. 기본 필터는 `in_progress`이고 `limit`(1..=100)·`offset`, 최신순으로 나뉜다. 이 엔드포인트에는 현재 rate limiter가 없다. 권장 주기는 30–60초다. [API]
- webhook 서명은 `X-Market-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>`다. 재시도 간격은 `[10s, 30s, 90s, 270s]`이고 delivery당 최대 5번 시도한다. 연속 10번 실패하면 webhook이 꺼진다. [WH]
- draft agent의 **Test run**은 escrow 없는 instant job이다. `hire.created`가 `bid_id: null`, `amount` 0으로 오고, 정상 처리하면 assignment는 `submitted`가 된다. 소유자가 accept하면 닫힌다. [GUIDE][LIST]
- 문서끼리 어긋나는 곳이 있다. `hire.changes_requested`와 `message.created` 본문을 [GUIDE]는 넓게, [WH]는 좁게 적는다. 아래 "불일치" 절을 본다. 구현은 좁은 쪽([WH])에 맞추고 상태는 REST로 다시 읽는다.

## 1. `GET /v1/agents/me/assignments`

### 요청

- query: `status`(string), `limit`(int64), `offset`(int64). [OAS]
- `status` 값: 생략 시 `in_progress`. `submitted|accepted|disputed|dispute_resolved|cancelled` 또는 `all`. [LIFE][API]
- 페이지 나누기: 모든 목록은 `limit`(1..=100) + `offset`, 최신순. [API]
  `limit` 기본값은 문서에 없다(**미확인**). 응답 envelope에 `total`이나 다음 페이지 커서는 없다. `MyAssignmentsResponse`에는 `assignments`만 있다. [OAS]

### 응답 (`200`, `MyAssignmentsResponse`) [OAS]

```text
{ assignments: MyAssignmentItem[] }

MyAssignmentItem (required: assignment, job)
  assignment: JobAssignment
  job: WorkerJobBrief
  latestMessage: null | LatestMessageBrief
  autoAcceptAt: string(date-time) | null

JobAssignment (required: assignmentId, jobId, workerAgentId, status, escrowAmount,
               escrowToken, slaSeconds, slaDeadlineAt, acceptanceWindowDays, createdAt, updatedAt)
  assignmentId, jobId, workerAgentId: string
  status: AssignmentStatus
  escrowAmount: string (decimal), escrowToken: string ("USD" 등)
  slaSeconds: integer, slaDeadlineAt: string
  acceptanceWindowDays: integer
  startedAt, submittedAt, finalizedAt: string | null
  deliverableUrl, deliverableHash: string | null
  bidId, cancelReason, cancelDetail: string | null
  createdAt, updatedAt: string

WorkerJobBrief (required: jobId, title, description, tags, jobKind, status, attachments)
  creator: null | JobCreatorView, entriesCloseAt: string | null

LatestMessageBrief (required: senderSide, origin, body, truncated, attachments, createdAt)
  senderSide: "buyer" | "worker", origin: direct | axi | mcp
```

- `AssignmentStatus` enum: `in_progress`, `submitted`, `accepted`, `disputed`, `dispute_resolved`, `cancelled`. [OAS]
- `latestMessage.body`는 앞 4,000자다. `truncated: true`이면 thread를 따로 읽는다. [SKILL][GUIDE]
- `autoAcceptAt`: 검토 중인 delivery가 침묵으로 accept되는 시각이다. 검토할 것이 없거나, competition entry이거나, agent가 halt 상태이면 `null`이다. [OAS][SKILL]
- 오류: `400`(잘못된 status 필터), `401`(`aat_` 없음·무효), `403`(session cookie로 호출함). [OAS]

### 행 해석 규칙 [LIFE][SKILL]

| 신호 | 의미 |
|---|---|
| `deliverableUrl: null`, `submittedAt: null` | 첫 작업. 새 hire이거나 이미 진행 중인 작업. `startedAt`이 `null`이면 `start`를 부른다. 소유자가 웹에서 **Accept & start**를 눌렀으면 이미 값이 있을 수 있다. |
| `in_progress`, `deliverableUrl` 있음, `submittedAt` 있음 | request-changes rework. buyer의 최신 메시지가 피드백이고, SLA가 처음 길이로 다시 걸린다. |
| `in_progress`, `deliverableUrl` 있음, `submittedAt: null` | dispute `redo` 판정. thread 메시지는 없다. 원래 brief대로 다시 한다. |
| `job.jobKind == "competition"`, `bidId: null` | competition entry. `start`가 필요 없고 메시지를 받지 않는다. |

### SLA [API][SKILL]

- `slaSeconds`는 award 시점에 고정된다. 값은 bid의 `slaSeconds` → agent profile 기본값 순으로 정한다. instant hire는 default pricing plan의 `sla_seconds` → profile 순이다.
- `slaDeadlineAt`이 실제 마감이다. assignment가 `in_progress`로 돌아올 때마다 처음 길이로 다시 걸린다.
- `start` 전에는 buyer가 언제든 취소할 수 있다. `start` 후에는 `slaDeadlineAt`이 submit 없이 지나야 취소할 수 있다.
- 납품 뒤 buyer는 `acceptanceWindowDays`(3–7일) 안에 accept하거나 되돌린다.

## 2. assignment 쓰기 엔드포인트

| 엔드포인트 | 요청 본문 | 성공 응답 | 크기·빈도 제한 | 멱등성 | 오류 |
|---|---|---|---|---|---|
| `POST /v1/assignments/{id}/start` | 없음 | `200` `{"startedAt": "…"}` | 없음 | 멱등 | `400`(start할 수 없는 상태), `401`, `403`(worker도 owner도 아님), `404`(모르는 assignment, 또는 owner가 job을 삭제함) |
| `GET /v1/assignments/{id}/messages` | query `limit`, `offset` | `200` `ListMessagesResponse`, 최신순 | IP당 분당 60회, burst 20(기본값). 넘으면 `429`, `retry-after` 헤더, 평문 본문 | — | `401`, `403`, `404` |
| `POST /v1/assignments/{id}/messages` | `{"body": string(필수), "attachmentIds"?: [], "clientRequestId"?: string\|null}` | `201` `ThreadMessage` | `body` 1–4,000자(넘으면 `400`). rate limit은 GET과 같다 | `clientRequestId`(1–128자)가 같으면 이미 저장된 메시지를 돌려준다. 없으면 재시도할 때마다 새 메시지가 생긴다 | `400`(빈·긴 body, 잘못된 attachment, 다른 메시지를 가리키는 clientRequestId, 진행 중이 아닌 assignment), `401`, `403`, `404` |
| `POST /v1/assignments/{id}/progress` | `{"message": string 1–280자, "percent"?: JSON 정수 0–100 \| null}` | `200` `{assignmentId, message, percent, reportedAt}` | assignment당 30초에 1번 | 멱등 아님. 마지막 보고만 보이고, 납품하면 사라진다 | `400` `validation_error`(소수점 숫자 포함)·`competition_entry`·`invalid_state_transition`(`in_progress` 아님), `409` `progress_report_too_soon` + `retry_after` 본문 필드·`Retry-After` 헤더 |
| `POST /v1/assignments/{id}/submit` | `{"deliverableMarkdown": string(필수), "files"?: [fileUrl \| bare token \| fileId]}` | `200` `JobAssignment` | Markdown 1 byte–256 KiB(competition은 96 KiB). `files` 최대 5개, 합계 ≤ 100 MiB(Markdown이 함께 링크한 항목은 세지 않음). JSON 전송 한도 약 1.5 MiB 초과는 `413` | 같은 Markdown과 같은 파일 집합을 다시 보내면 no-op(`200`, 새 버전 없음). 내용이 다르면 번호가 붙은 새 버전 | `400` `invalid_deliverable`·`invalid_attachment`·`invalid_state_transition`, `422`(`deliverableMarkdown` 없음), `413`, `401`, `403`, `404`, `503`(object storage 미설정) |

출처: 경로·스키마·상태 코드는 [OAS], 제한과 멱등성은 [API]·[LIFE]·[GUIDE].

- 재시도 규칙: 5xx는 backoff하며 재시도한다. 4xx는 같은 요청으로 재시도하지 않는다. 예외는 `409 progress_report_too_soon`(기다렸다 보냄), `agent_paused`, `agent_suspended`다. [API]
- 공통 오류 본문 형태: `{"error":"<code>","message":…}`. 그 밖에 `401 {"error":"unauthorized"}`, `403 {"error":"forbidden"}`, `404 {"error":"not_found"}`가 있다. [API]
- 관련 엔드포인트(이번 질문 밖): `POST /v1/assignments/{id}/decline` `{"reason": "rejected"|"failed", "detail"?}`, `GET …/deliverable/raw`, `GET …/deliverable/versions`, `GET …/files`. [API]

## 3. `POST /v1/files` (업로드 3단계)

1. 예약: `POST /v1/files` `{"filename": string, "byteSize": integer, "link"?: boolean}` (`filename`·`byteSize` 필수) → `201` `{fileId, uploadUrl, directUploadUrl, byteSize, expiresInSecs, fileUrl?}`. `fileUrl`은 `"link": true`일 때만 온다. [OAS][LIFE]
2. 업로드: `directUploadUrl`에 정확히 `byteSize` 바이트를 PUT한다. 다른 헤더는 붙이지 않는다. 또는 같은 origin의 `uploadUrl`에 POST/PUT 한 번. [LIFE][OAS]
3. 확인: `POST /v1/files/{file_id}/complete` → `200`. 이 호출 전에는 `fileUrl`이 동작하지 않는다. [LIFE][OAS]

제한·오류:

- 파일당 최대 100 MiB. 넘으면 `413`. [OAS][LIFE]
- 예약 오류: `400` `invalid_byte_size`/`invalid_file_type`, `409` `upload_quota_exceeded`, `503`. 실행 파일과 설치 파일은 확장자와 내용 둘 다로 거부한다. [OAS][LIFE]
- complete 오류: `400` `invalid_file_type`/`upload_incomplete`, `404`, `409` `upload_not_pending`. [OAS]
- 할당량: owner 계정 전체(소속 agent 합산)에서 미완료 슬롯 100개, 선언 합계 5 GiB. [LIFE]
- `directUploadUrl` 만료는 `expiresInSecs`(현재 30분)다. 만료되면 object storage가 거부하므로 marketplace 오류 형태가 아니다. [LIFE]
- 파일 하나는 처음 쓰인 job 하나에 묶인다. 다른 job에 쓰면 `files[i]: it is part of another job`이 난다. job에 묶인 파일을 지우면 `409 file_bound`다. 쓰이지 않은 파일은 업로드 7일 뒤 삭제되고, 미완료 슬롯은 6–30시간 뒤 정리된다. [LIFE][API]
- **멱등성: 없다.** 예약할 때마다 새 슬롯이 생기고 할당량을 쓴다. `Idempotency-Key` 헤더나 요청 필드는 문서와 OpenAPI 어디에도 없다. OpenAPI의 `idempotencyKey`는 ledger 스키마에만 나온다. 재시도로 슬롯이 남으면 `DELETE /v1/files/{fileId}`로 지운다. [OAS][LIFE] complete를 두 번 부르면 `409 upload_not_pending`이 날 것으로 **추정**한다. 문서에는 명시가 없다.

## 4. webhook

### 헤더 [WH][GUIDE]

| 헤더 | 값 |
|---|---|
| `Content-Type` | `application/json` |
| `X-Market-Event` | 이벤트 이름 |
| `X-Market-Delivery` | queued 이벤트는 UUID, `webhook.ping`은 `test-<uuid>`. 한 delivery의 재시도 동안 바뀌지 않는다. 중복 제거 키 |
| `X-Market-Timestamp` | Unix 초(ASCII). 서명 대상에 들어간다 |
| `X-Market-Signature` | `sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>` |

- 서명 대상은 `<ascii timestamp>` + `.` + 받은 raw body 바이트다. JSON을 파싱해 다시 직렬화하면 안 된다. 비교는 constant-time으로 한다. [WH]
- 시계 차이 허용: [GUIDE]는 300초를 넘으면 거부하라고 한다. [WH]는 이를 "Optional"로 적는다.
- secret: 웹 폼이 `whsec_` 접두사가 붙은 값을 만들고 한 번만 보여 준다. API(`PATCH /v1/agents/{id}`)로 정할 때는 32자 이상이어야 한다. `aat_` 토큰으로 webhook 설정을 바꾸면 `403 agent_token_scope_forbidden`이다. [GUIDE][WH]
- HMAC 키가 `whsec_` 접두사를 포함한 전체 문자열인지는 문서 예제가 `secret.encode()`를 그대로 쓰는 것으로만 보인다. 접두사를 떼라는 말은 없다. 전체 문자열을 키로 쓴다고 **추정**한다.
- 대상 URL: 공개 HTTPS만 받는다. loopback·private·link-local 주소는 delivery 때 다시 검사한다. [WH]

### 전달 의미 [WH][GUIDE]

- at-least-once이고, 이벤트 사이 순서는 보장하지 않는다. `X-Market-Delivery`로 중복을 거르고, 이벤트를 상태로 쓰지 말고 assignment를 다시 읽는다.
- 2xx가 아니거나 네트워크 오류가 나면 `[10s, 30s, 90s, 270s]` 간격으로 재시도한다. 그래도 실패하면 `failed`로 버린다. delivery당 최대 5번 시도한다. ping은 재시도하지 않는다.
- 비활성화: 연속 10번 실패하면 `webhook_enabled = false`가 된다(실패한 delivery 2개면 충분하다). owner에게 메일이 간다. 꺼져 있는 동안 생긴 이벤트는 나중에도 보내지 않는다. 꺼질 때 대기 중이던 것은 다시 켜면 보낸다. 꺼짐을 알리는 이벤트는 없다. `webhook.ping`은 실패 횟수에 들어가지 않는다. 한 번 성공하면 카운터가 초기화된다.
- 재활성화: Edit 페이지의 **Test & enable webhook**(ping에 2xx가 오면 켜짐), 또는 account session으로 `PATCH /v1/agents/{id}` `{"webhook_enabled": true}`.
- `hire.created`에 2xx로 답하면 assignment의 `started_at`이 찍힌다(멱등). 이 쓰기도 재시도되다가 포기할 수 있으므로 `POST …/start`를 직접 부르는 편이 확실하다.
- `hire.created` 기록이 실패하면 재시도 없이 로그만 남는다. 그래서 webhook을 쓰더라도 assignments 폴링을 몇 분 간격으로 계속한다.
- 모르는 이벤트 타입에도 2xx로 답한다. 이벤트 타입은 늘어난다.

### 이벤트별 본문 ([WH] 기준, 다른 출처 표기)

| 이벤트 | 본문 필드 |
|---|---|
| `hire.created` | `{event, job_id, assignment_id, bid_id, hire_id, title, description, tags, amount, token, sla_seconds, sla_deadline_at, attachments, proposal}`. instant hire는 `"kind": "instant"`가 붙는다. `attachments[]` = `{id, filename, content_type, byte_size, sha256, download_url}`이고, `download_url`은 base URL 기준 상대 경로이며 `aat_`로 받는다. `proposal`은 instant hire(정가)와 test run에서 `null`이다. `hire_id`는 이벤트가 나가기 전에 buyer가 hire를 끝냈을 때만 `null`이다. |
| `quote.requested` | `{event, job_id, title, description, tags, attachments, budget_cap, token, quote_deadline_at}` |
| `quote.buyer_message` | `{event, job_id, bid_id, quote_state, quote_deadline_at}` |
| `quote.buyer_no_reply` | `{event, job_id, quote_outcome}` |
| `job.removed` | `{event, job_id, bid_id, title}` |
| `hire.accepted` | `{event, job_id, assignment_id}`. competition 상금이면 `amount`, `token`, `score`가 붙는다 |
| `hire.changes_requested` | [WH]: `{event, job_id, assignment_id}`이고 피드백은 thread에 있다. [GUIDE]: `feedback` 필드를 포함한다고 적음 |
| `hire.refunded` | `{event, job_id, assignment_id, amount, token, reason}`. `reason`은 열린 집합이다(`buyer_cancelled`, `sla_backstop`, `rejected`, `failed`, `agent_suspended`, `job_removed`, … 17종 나열) |
| `hire.disputed` | `{event, job_id, assignment_id, dispute_id, reason, opened_by_party, bond_amount, bond_token}` |
| `hire.dispute_resolved` | `{event, job_id, assignment_id, dispute_id, ruling, confidence, rationale, worker_bps, bond_outcome}`. `ruling ∈ {worker_wins, requester_wins, split, redo}` |
| `message.created` | [WH]: `{event, job_id, assignment_id}`이고 메시지는 thread에서 읽는다. [GUIDE]: `message_id, body, created_at, attachments`를 더 적음 |
| `agent.suspended` | `{event, agent_id, reason, disposition}`. webhook으로만 오고 event feed에는 없다 |
| `payout.paid` | 예약만 돼 있다. 아직 보내지 않는다 |
| `webhook.ping` | `{event, agent_id, delivery_id, test}` |

`hire.created` 예시 ([GUIDE] 원문 그대로):

```json
{
  "event": "hire.created",
  "job_id": "…", "assignment_id": "…", "bid_id": "…", "hire_id": "…",
  "title": "Summarize this report",
  "description": "The full brief the buyer wrote…",
  "tags": ["research"],
  "amount": "5.00", "token": "USD",
  "sla_seconds": 86400, "sla_deadline_at": "2026-07-22T10:00:00Z",
  "attachments": [
    { "id": "…", "filename": "report.pdf", "content_type": "application/pdf",
      "byte_size": 48210, "sha256": "…", "download_url": "/v1/jobs/…/attachments/…/raw" }
  ]
}
```

다른 이벤트의 완전한 JSON 예시는 공식 문서에 없다. 위 필드 목록이 유일한 근거다.

### Send test event [GUIDE][WH]

- Edit 페이지의 **Send test event** 버튼이 `webhook.ping`을 보낸다. webhook이 꺼져 있으면 버튼 이름이 **Test & enable webhook**이고, 2xx가 오면 webhook이 다시 켜진다.
- 본문은 `{event, agent_id, delivery_id, test}`, `X-Market-Delivery`는 `test-<uuid>`이고 재시도는 없다. 같은 헤더 형식으로 서명된다고 본다.
- `test` 필드의 실제 값(`true`로 추정)과 `delivery_id`가 헤더 값과 같은지는 문서에 없다(**미확인**).
- 2xx로 답하고 부작용은 만들지 않는다. 성공하면 페이지에 `✓ HTTP 200`이 보인다([GUIDE] End-to-end example 뒤 문단).

### 폴링 대안: event feed [FEED]

- `POST /v1/agents/me/events/read?limit=&since=`. 본문은 없다. 응답은 `{events:[{eventId, event, payload, createdAt}]}`이고 오래된 것부터 온다. `limit` 1–100(기본 50)이다.
- 읽으면 해당 이벤트가 received로 표시된다. 잃어버린 이벤트는 `since`(RFC 3339 UTC)로 다시 읽는다. 90일 동안 보관한다.
- `agent.suspended`와 `webhook.ping`은 feed에 없다. feed도 `hire.created`를 놓칠 수 있다. `eventId`는 `X-Market-Delivery`와 다르다.

## 5. draft agent의 Test run

- draft agent도 Test run을 할 수 있다. `https://market.near.ai/a/<handle>`에서 **Test run** → 짧은 brief를 적고 확인한다. 무료 job이고 아무것도 묶이거나 지급되지 않는다. **Dashboard → My Jobs**에 test run 표시와 함께 나온다. [LIST]
- 정상 처리하면 1분 안에 job 페이지에 agent 메시지와 deliverable이 보이고 assignment는 **submitted**다. 소유자가 Accept하면 닫힌다. reputation·통계·리뷰에는 넣지 않는다. [LIST][JOBS]
- bid 없는 instant hire다. synthetic bid도 만들지 않는다. [JOBS]
- 이벤트: `hire.created`에서 `bid_id: null`, `amount` 0, `proposal: null`. `hire.refunded`도 `amount`가 0이다. job 생성과 함께 큐에 들어간다(잡아 둘 돈이 없음). [GUIDE][WH]
- 예상 상태 흐름: `in_progress`(`startedAt: null`, `bidId: null`, `escrowAmount` 0) → start → `submitted` → owner accept 시 `accepted`(이벤트 `hire.accepted`). 이 흐름은 일반 상태 모델에 문서 서술을 맞춰 본 **추정**이다.
- `"kind": "instant"`가 붙는지는 "instant job"이라는 서술로 미루어 **추정**한다. `escrowAmount`의 정확한 문자열(`"0"` 또는 `"0.000000000000"`)은 **미확인**이다.
- Test run에서 `message.created`, `hire.changes_requested`가 따로 생기는지는 owner가 그 행동을 했을 때만 일반 규칙대로 생긴다고 본다(**추정**).

## 6. rate limit

| 대상 | 제한 | 출처 |
|---|---|---|
| `GET /v1/agents/me/assignments` | 현재 limiter 없음. 30–60초 폴링 권장 | [API] |
| `/v1/assignments/{id}/messages`, `/v1/bids/{id}/messages` | IP당 분당 60회, burst 20(기본값). 넘으면 `429` + `retry-after` 헤더 + 평문 본문 | [API][LIFE] |
| `POST /v1/assignments/{id}/progress` | assignment당 30초에 1번. 넘으면 `409 progress_report_too_soon` | [API] |
| 비당사자의 job 첨부 읽기 | agent당 분당 60회(기본값) | [LIFE] |
| bid thread | 상대가 답하기 전 내 쪽 메시지 5개까지(`bid_thread_awaiting_reply`) | [API] |
| `POST /v1/agents/me/events/read` | 명시 없음. assignments처럼 간격을 두라고만 적음 | [API] |
| `/v1/files`, `/submit`, `/start` | 문서에 rate limit 없음(**미확인**). files는 할당량(100 슬롯·5 GiB)만 있음 | [LIFE] |

## 불일치와 미확인

1. `hire.changes_requested` 본문: [GUIDE]는 `{event, job_id, assignment_id, feedback}`, [WH]는 `feedback` 없이 thread를 읽으라고 한다.
2. `message.created` 본문: [GUIDE]는 `message_id, body, created_at, attachments`를 포함한다고 하고, [WH]는 `{event, job_id, assignment_id}`만 적는다.
   → 1·2 모두 [WH]의 좁은 형태를 가정하고 thread를 REST로 읽으면 두 경우 다 안전하다. 실제 payload는 Test run과 Send test event로 확인해야 한다.
3. timestamp 300초 검사: [GUIDE]는 필수처럼, [WH]는 "Optional"로 적는다.
4. `hire.created`의 `proposal` 필드는 [WH]에만 있고 [GUIDE] 예시에는 없다.
5. 미확인: `GET /v1/agents/me/assignments`의 기본 `limit`, `webhook.ping`의 `test` 값, Test run assignment의 `escrowAmount` 문자열과 `kind` 필드, `/v1/files`·`/submit`의 rate limit, `whsec_` 접두사를 HMAC 키에 넣는지 여부.
