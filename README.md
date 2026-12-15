# paseo-plugins

Plugins for [Paseo](https://paseo.sh). One folder per plugin, each self-contained.

| Plugin | ID | What it does |
| --- | --- | --- |
| [`skills/`](skills) | `skills` | Lists the agent skills available to a session, shows where each comes from, renders its `SKILL.md`, and invokes it. |
| [`github-board/`](github-board) | `illuwa-github-board` | **GitHub (illuwa)**: 내가 작성했거나 내 저장소에 열린 이슈·초안 PR·열린 PR·토론을 네 열로 보여 주는 사이드바 보드. |
| [`launchd-jobs/`](launchd-jobs) | `launchd-jobs` | Schedules shell commands through launchd on the daemon's Mac — a cron expression or an interval, run whether or not Paseo is open, with run history and logs. macOS only. |
| [`herald/`](herald) | `herald` | A sidebar panel of every agent waiting on you — a question, a permission, a finished turn — each with a one-sentence summary a helper agent wrote, and the Paseo app speaks that sentence when it happens. |
| [`model-pricing/`](model-pricing) | `model-pricing` | One sidebar table of what every model costs, across Anthropic, OpenAI, Fireworks AI, Ollama Cloud and OpenRouter, with the context window and capabilities beside each price. |
| [`firstmate/`](firstmate) | `firstmate` | Talk to one first mate agent and it runs a crew of worker agents, each in its own git worktree, with a sidebar board of the crew beside the conversation. A Paseo-native take on [firstmate](https://github.com/kunchenguid/firstmate). |
| [`browser-only/`](browser-only) | `paseo-browser-only` | 이 포크 전용. 모든 Paseo agent에 Paseo 브라우저를 먼저 쓰라는 지침을 넣고, Claude Code·Codex에는 브라우저 차단 훅을 켭니다. npm에 배포하지 않습니다. |
| [`trigger-preset/`](trigger-preset) | `trigger-preset` | 이 포크 전용. Paseo Hub 트리거의 모델 프리셋(claude·glm·normal)을 보고 전환합니다. `trigger-preset` CLI도 여기 있습니다. npm에 배포하지 않습니다. |
| [`vscode-open-remote/`](vscode-open-remote) | `vscode-open-remote` | [panrafal/paseo-plugins](https://github.com/panrafal/paseo-plugins/tree/main/vscode-open-remote)에서 옮긴 수정본. composer 위 Editor 버튼으로 agent 작업 폴더를 VS Code Remote-SSH·Cursor·vscode.dev로 엽니다. npm에 배포하지 않습니다. |
| [`auto-pin/`](auto-pin) | `auto-pin` | 이 포크 전용. 사람이 메시지를 보낸 세션의 워크스페이스를 사이드바 "고정됨"에 한 번 자동으로 올립니다. npm에 배포하지 않습니다. |

## Install

illuwa GitHub 보드의 패키지 이름은 `@illuwa-soft/paseo-github-board`다.
npm이나 작업 worktree 대신 정식 체크아웃의 `main`에서 설치한다:

```bash
paseo plugin install /Users/cinos81/works/paseo-plugins/github-board
```

정식 `main`에서 `git pull --ff-only` 후 `paseo plugin reload illuwa-github-board`로 갱신한다.
분리된 설정과 개발 검증은 [보드 설치 안내](github-board#install)를 따른다.
아래 명령은 나머지 upstream 플러그인에 대한 안내다.

Plugins install individually — there is no repo-wide install. On **Paseo 0.9 or
newer**, each one is an npm package:

```bash
paseo plugin install npm:@gpambrozio/paseo-skills
paseo plugin install npm:@gpambrozio/paseo-launchd-jobs
paseo plugin install npm:@gpambrozio/paseo-herald
paseo plugin install npm:@gpambrozio/paseo-model-pricing
paseo plugin install npm:@gpambrozio/paseo-firstmate
```

Add `@<version>` to install an exact one. npm is only how the daemon fetches the
files; nothing else about the plugin changes.

On Paseo 0.8, install the last release that supported it from this repository instead:

```bash
paseo plugin add gpambrozio/paseo-plugins --path skills
paseo plugin add gpambrozio/paseo-plugins --path launchd-jobs
paseo plugin add gpambrozio/paseo-plugins --path herald
paseo plugin add gpambrozio/paseo-plugins --path model-pricing
```

The daemon clones this repo under `$PASEO_HOME/plugins` and runs no package
manager; every plugin is source only, and everything they import at runtime the
host provides. Pin a release with `--ref <tag>`, or follow the branch with
`paseo plugin status` and `paseo plugin update --all`.

To hack on one, install from a clone of your own instead:

```bash
git clone https://github.com/gpambrozio/paseo-plugins.git
cd paseo-plugins/<plugin>
npm install
npm run typecheck
paseo plugin install "$PWD"
```

`paseo plugin install` records the directory, so keep that clone where it is —
the daemon loads each plugin from that path every time it starts. Moving this
repo means reinstalling every plugin you installed from it.

The daemon needs `"pluginsEnabled": true` in its `config.json`, and Paseo
**0.9.0 or newer** — **0.11.0** for a plugin drawn with Paseo 0.11's screens and
sidebar rows. Each plugin's `paseo-plugin.json` declares which, and an older
daemon refuses to load it rather than degrading.

## Layout

Each folder is an independent npm project with its own `package.json`,
`node_modules`, and `paseo-plugin.json`. There is no workspace root on purpose:
`paseo plugin install` points the daemon at a single directory, and hoisting
dependencies above that directory has not been verified against the plugin
loader.

Plugin code is trusted and unsandboxed. The server half runs next to the daemon
with its files, processes, and credentials; the client half runs inside the
Paseo app. Read the source before installing anything here.

## License

MIT — see [LICENSE](LICENSE).
