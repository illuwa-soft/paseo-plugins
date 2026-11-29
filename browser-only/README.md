# browser-only

Paseo가 여는 모든 agent 세션에 Paseo 브라우저(`mcp__paseo__browser_*`)를 기본으로 쓰라는 지침을
넣는다. 여러 호스트와 agent가 같은 탭을 함께 보게 하려는 것이다. 이 포크 전용이고 npm에 배포하지 않는다.

## 동작

- `agent.session_open` 직전에 `appendSystemPrompt`로 지침을 붙인다. Paseo(`2c2393f0a` 기준)는 이 값을
  Claude Code, Codex, OpenCode, omp, 플러그인 provider에 전달한다. ACP 계열(copilot, cursor, kimi,
  kiro, trae, generic ACP)은 시스템 프롬프트를 받지 않아 지침이 닿지 않는다.
- provider의 `extends`를 `$PASEO_HOME/config.json`에서 따라가 기반이 `claude`나 `codex`이면
  `PASEO_BROWSER_ONLY=1`을 넣고 차단 문장을 덧붙인다. 실제 차단은
  `~/.agents/hooks/paseo_browser_guard.py` PreToolUse 훅이 한다. 이 훅은 이 저장소 밖에 있다.
- 다른 provider에는 차단 장치가 없어 지침만 들어간다.
- Paseo 밖에서 실행한 agent에는 영향이 없다.

## 설치

```bash
cd browser-only && npm ci
paseo plugin install <이 폴더의 절대 경로>
```

설치는 경로를 기록하므로 이 폴더를 옮기면 다시 설치해야 한다. 문구를 고친 뒤에는
`paseo plugin reload paseo-browser-only`로 다시 불러온다. 이미 열린 세션에는 적용되지 않는다.
