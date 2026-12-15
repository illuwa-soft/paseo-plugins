# auto-pin

이 포크 전용. 사람이 한 번이라도 직접 메시지를 보낸 세션의 워크스페이스를 사이드바 "고정됨"에 자동으로 올린다. npm에 배포하지 않는다.

- `agent.turn.after` hook에서 마지막 turn들을 읽는다. 출처 표시가 없는 `user_message` 가운데 `Hub execution:`으로 시작하지 않는 것이 있으면 사람 메시지로 본다. 에이전트 간 메시지·알림·스케줄은 데몬이 `tool_call`로 바꾸므로 세지 않는다.
- 워크스페이스 metadata에 `auto-pin.seenAt`이 없을 때만 표식을 남기고 고정한다. 표식이 있으면 아무것도 하지 않으므로 사용자가 해제한 고정을 다시 덮어쓰지 않는다.
- 서버가 처음 시작한 뒤 첫 hook에서 (timeline을 사람 메시지를 찾거나 시작에 닿을 때까지 거슬러 읽는다) 보관되지 않은 에이전트를 한 번 훑어 소급 고정한다. 에이전트가 하나라도 실패하면 완료 파일을 쓰지 않아 다음 시작에 다시 한다. 완료 시각은 `$PASEO_HOME/plugin-data/auto-pin/backfill.json`에 남는다.
- Paseo 0.20.2 이상이 필요하다. 에이전트 메시지를 `tool_call`로 바꾸는 투영을 0.20.2에서만 확인했고, 그 전 데몬에서는 에이전트 메시지가 사람 메시지로 보여 대량 오탐이 난다. SDK 고정은 0.18.1이다.
- background 에이전트와 `workspaceId`가 없는 에이전트는 건너뛴다.
- `session-cleanup` pin-ttl은 고정된 워크스페이스를 보관하지 않는다. 자동 고정된 곳은 해제하기 전까지 정리되지 않는다.

## 설치

정식 main checkout에서 디렉터리로 설치한다.

```bash
paseo plugin install /Users/cinos81/works/paseo-plugins/auto-pin
```

갱신은 `git pull --ff-only` 뒤 `paseo plugin reload auto-pin`이다.
