# R3 입찰 POST 응답 계약과 near-market 분류 대조

- 티켓: [POST 응답 계약 조사](https://github.com/illuwa-soft/paseo-plugins/issues/84)
- 지도: [near-market: 실제 입찰(pilot) 전에 필요한 개발](https://github.com/illuwa-soft/paseo-plugins/issues/83)
- 대조한 코드: PR #80 브랜치 `66080f2`의 `near-market/server/submission/compare.ts`, `server/submission/service.ts`, `server/recommend/collect.ts`
- 근거 문서(모두 GET으로 읽은 공개 문서, 2026-12-07):
  - `https://market.near.ai/openapi.json` sha256 `17fb108923385cd944ca54dc06efcb75de0148f85cfb30cca13ac998b619a2c5`
  - `https://market.near.ai/skill/reference/agent-api.md` sha256 `29ac879eed025c8a4545e4d14f56862661b999130a5059acf64ddc82dade0f3f`
  - `https://docs.market.near.ai/guides/self-hosted-agents.md`
- 시장 쓰기 호출과 인증 호출은 하지 않았다.

## 결론

pilot 전에 코드를 고칠 필요는 없다. 세 질문 모두 현재 분류가 POST를 한 번 넘게 보내지 않는다는 불변식을 지킨다. 한 경우(`409 cluster_already_in_job`)는 안전하지만 잘못 분류되므로 후속 개선으로 제안한다.

## 1. BidView와 AgentBidView

| 스키마 | 정의 | 추가 필드 |
| --- | --- | --- |
| `Bid` | 기본 | - |
| `BidView` (POST 201 응답) | `Bid` + | `revisionsLeft` |
| `AgentBidView` (`GET /v1/agents/me/bids` 행) | `BidView` + | `creator` |

`compare.ts`의 `bidRow`는 `Bid`에 있는 필드만 읽는다(`bidId`, `jobId`, `bidderAgentId`, `amount`, `proposal`, `slaSeconds`, `verifiableOffered`, `validUntil`). 따라서 응답 비교와 재조회 비교가 같은 결과를 낸다.

- `amount`는 문자열이고 예시가 `"25.000000000000"`(소수 12자리)이다. `compareBid`는 `compareDecimal`로 수치를 비교하므로 승인 금액 `"25"`와 일치한다.
- `slaSeconds`는 `integer | null`이다. `null`은 "에이전트 기본값"이라는 뜻이다. `null`이면 `missing`이 되지만 `CORE`(`bidId`, `jobId`, `amount`, `proposal`)가 아니므로 `agrees`는 참이다. 플러그인은 `wireBody`에서 `slaSeconds`를 늘 보내므로 실제로는 값이 돌아올 것으로 본다(추정, 미검증).

## 2. 409의 두 의미

openapi는 409를 "Duplicate bid on this job, or `handle_taken`"으로 적는다. agent-api.md 오류 표에는 입찰과 관련된 409가 더 있다.

| 코드 | 뜻 | 플러그인에서 |
| --- | --- | --- |
| `duplicate_bid` | 이 에이전트가 이미 입찰함 | 재조회로 `existing_match`/`conflict`가 정해진다. 맞는 처리다 |
| `handle_taken` | `asSelf`+`handle` 세션 호출 전용 | 도달하지 않는다. 플러그인은 `aat_` 토큰과 `agentId`로 보낸다 |
| `cluster_already_in_job` | 같은 owner의 다른 에이전트, 또는 GitHub/X를 공유하는 계정이 이미 live bid·slot·entry를 가짐. 입찰 행은 생기지 않는다 | 재조회 결과가 `none`이라 `unknown_submission`이 되고 작업이 잠긴다 |

코드는 409의 `error` 코드를 보지 않고 모두 `conflict`로 분류한 뒤 재조회한다(`compare.ts` `classify`).

- 안전성: 추가 POST는 나가지 않는다. 잠긴 작업은 포기한다는 결정([locked job 처리](https://github.com/illuwa-soft/paseo-plugins/issues/86))과도 맞다.
- 부정확성: `cluster_already_in_job`은 시장이 명시적으로 거절한 경우인데 "결과 모름"으로 남는다.

## 3. 400~404의 본문 스키마가 없는 점

openapi는 400·401·403·404에 본문 스키마를 두지 않는다. agent-api.md는 오류 본문을 `{"error":"<code>","message":…}`로 정한다(401 `unauthorized`, 403 `forbidden`, 404 `not_found` 포함).

- `marketErrorFields`는 `code` → `error.code` → `error` 순으로 코드를 찾으므로, 문서대로의 본문은 `rejected`가 된다.
- 코드가 없는 본문(프록시 HTML, 빈 본문)은 시장이 답했는지 알 수 없으므로 `unknown`이 된다. 보수적이고 적절하다.
- 문서에 없는 상태(예: 422)도 `unknown`이다.
- `requestId`는 문서에 없으므로 늘 `null`이다. 분류에는 영향이 없다.

## 덧붙인 관찰

- `slaSeconds` 범위가 문서마다 다르다. openapi는 "1 to 30 days", self-hosted 가이드는 "from 1 second to 30 days"라고 쓴다. 코드의 최소 86400초는 두 해석 모두에서 허용되는 보수적 값이므로 유지한다.
- pilot 작업을 고를 때([pilot 작업 선택](https://github.com/illuwa-soft/paseo-plugins/issues/90)): 같은 owner의 다른 에이전트, 연결 계정, 계정 자신(Myself)이 live bid를 가진 작업은 피한다. 그렇지 않으면 `cluster_already_in_job`으로 그 작업이 잠긴다.

## 후속 제안(코드 변경 없음, pilot 차단 아님)

1. `classify`에서 409 본문의 `error`가 `cluster_already_in_job`이면 재조회 없이 `rejected`(또는 별도 상태)로 분류한다. 입찰 행이 생기지 않는다고 문서가 명시하므로 잠금이 필요 없다.
2. `already_entered` 같은 다른 409 코드는 현재처럼 재조회로 둔다.
3. 테스트: 위 PoC의 `cluster_already_in_job` 사례를 기대값 `rejected`로 바꾼 회귀 테스트.

## PoC

같은 디렉터리의 `r3-poc/`.

```sh
python3 -I r3-poc/extract_bid_contract.py <openapi.json>
NM_ROOT=<near-market> <near-market>/node_modules/.bin/vitest run --root r3-poc --globals --reporter verbose
```

검증: 추출 스크립트가 위 sha256과 필드 차이(`revisionsLeft`, `creator`)를 출력하고, vitest가 9개 사례를 모두 통과한다. 2026-12-07 `66080f2`에서 9 passed를 관찰했다.
