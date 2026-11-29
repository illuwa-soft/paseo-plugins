# Changelog

`browser-only`의 주요 변경. 이 포크 전용 플러그인이며 npm에 배포하지 않는다.

## [0.1.0] — 2026-11-29

### Added

- **모든 Paseo agent가 Paseo 브라우저를 기본으로 쓰도록 지침을 넣는다.** 웹 검색 뒤 원문 확인,
  사용자에게 화면 보여주기·로그인 넘기기, 웹앱 검증을 Paseo 탭에서 하라는 문구가 provider와
  상관없이 세션 시스템 프롬프트에 붙는다. 웹 검색과 curl API 호출은 그대로 허용한다.
- **Claude Code·Codex 계열에는 차단도 켠다.** `extends`로 이 둘을 잇는 custom provider를 포함해
  `PASEO_BROWSER_ONLY=1`을 넣고, PreToolUse 차단 훅이 다른 브라우저 도구를 막는다는 문장을 덧붙인다.
- `/Users/cinos81/works/paseo-browser-only`(버전 관리 밖)에서 이 저장소로 옮겼다. 이전에는
  Claude Code·Codex에만 금지 문구를 넣었다.
