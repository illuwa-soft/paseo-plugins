# Changelog

`vscode-open-remote`의 주요 변경. [panrafal/paseo-plugins](https://github.com/panrafal/paseo-plugins/tree/main/vscode-open-remote)
원본(MIT)을 이 포크로 옮긴 것이며 npm에 배포하지 않는다. 같은 수정은 upstream에도 PR로 보낸다.

## [0.2.0] — 2026-12-20

### Added

- **워크스페이스 머리줄 버튼.** 워크스페이스 머리줄의 GitHub 버튼 옆에 아이콘 버튼을 단다.
  누르면 에이전트의 작업 폴더가 아니라 워크스페이스 폴더를 원격 편집기로 연다.
  휴대폰에서는 입력창 버튼과 같이 숨긴다.

## [0.1.0] — 2026-12-08

### Fixed

- **Paseo 0.18 이상 데몬에서 빌드되지 않던 문제.** client 번들이 `@getpaseo/client`에서 타입을
  가져오던 것을 SDK의 `PluginClientContext`에서 유도하도록 바꿨다. 손으로 쓴 SDK 타입 파일을
  지우고 실제 SDK를 쓴다. deprecated된 `/client/react-native` 대신 `/client/ui`를 쓴다.
- **Editor 버튼을 누르면 `Cannot read properties of null (reading 'trim')`이 나던 문제.**
  버튼이 로딩 스피너로 바뀌며 아이콘이 정리되기 전에 호스트 이름과 모바일 여부를 먼저 읽어 둔다.
- **데스크톱 앱에서 VS Code 대신 빈 Paseo 창만 떴다 사라지던 문제.** `window.open` 대신 SDK의
  `openExternalUrl`로 연다. `vscode://` 링크를 열려면 Paseo 앱 0.20.0 이상이 필요하다.
- `requirements.paseo`를 `>=0.13.0`으로 올렸다.
