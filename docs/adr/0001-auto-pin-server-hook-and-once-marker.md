# 자동 고정은 서버 hook에서 판별하고 워크스페이스마다 한 번만 고정한다

사람이 다룬 워크스페이스를 사이드바 "고정됨"에 자동으로 올리는 `auto-pin` 플러그인([#115](https://github.com/illuwa-soft/paseo-plugins/issues/115))은 판별을 앱이 아니라 데몬 쪽 `agent.turn.after` hook에서 한다. 이 hook에는 history가 실려 오지 않는다. 그래서 `timeline.refetch({direction: "tail", wholeTurns: true})`로 마지막 몇 turn을 다시 읽고, `Hub execution:`으로 시작하지 않는 `user_message`가 있는지 본다. 앱 composer에는 전송 이벤트가 없어서, 앱이 꺼져 있어도 동작하는 방법은 서버 hook뿐이다. 처음 알아본 워크스페이스에는 metadata `auto-pin.seenAt`을 남기고 고정은 그때 한 번만 하므로, 사용자가 해제한 고정은 다시 덮어쓰지 않는다.

## 근거

설치된 Paseo 0.20.2 원문에서 확인했다(`@getpaseo/server`의 `agent/agent-messages/envelope.js`). 데몬은 다음 메시지에 출처 표시를 붙인다.

- 에이전트 간 메시지
- 알림 네 가지(`finished`, `errored`, `permission-required`, `closed`)
- 스케줄 실행
- 변경 요청 갱신

timeline에 투영할 때 이 메시지들은 `tool_call`이 된다. 사람 프롬프트는 표식이 벗겨진 채 `user_message`로 남는다. `PASEO_AGENT_ID`가 있는 `paseo send`는 `agent-message` 출처를 받는다. 이 동작이 어느 버전에 들어왔는지는 원문으로 확인하지 못했다.

## Considered Options

- **사람 메시지의 범위:** 권한 승인과 질문 응답은 세지 않는다. 자동화 세션에서 승인만 한 것까지 고정 목록에 들어오기 때문이다. AI 출처 라벨이 붙은 세션도 제외하지 않는다. 사람이 Hub 세션에 답장한 것은 고정 대상이다.
- **해제 존중:** 사람 메시지가 올 때마다 다시 고정하는 안은 사용자의 해제를 무시해서 고르지 않았다.
- **판별 위치:** `session-cleanup`에 합치는 안은 주기적으로 도는 정리 작업과 turn마다 하는 판별이 한 플러그인에 섞여서 고르지 않았다.
- **소급:** 서버가 처음 시작할 때 한 번, 보관되지 않은 워크스페이스를 같은 규칙으로 훑는다.

## Consequences

- `session-cleanup`(pin-ttl 정책)은 고정된 워크스페이스를 보관하지 않는다. 그래서 자동 고정된 워크스페이스는 사용자가 해제하기 전까지 정리되지 않는다. 이 효과를 의도한 것으로 받아들인다.
- 출처를 붙이지 않고 API로 보낸 프롬프트는 사람 메시지로 셀 수 있다. 다른 플러그인이 보낸 프롬프트가 그런 예다. 이 정도 오탐은 받아들인다.
- 플러그인을 제거해도 워크스페이스에 남긴 표식과 고정 상태는 남는다. 다시 설치해도 표식이 있으므로 해제된 고정을 되살리지 않는다.
