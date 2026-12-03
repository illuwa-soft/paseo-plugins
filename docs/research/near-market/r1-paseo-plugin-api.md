# R1. 플러그인 server에서 쓸 Paseo SDK·데이터 디렉터리·알림 API (Paseo 0.18.1)

티켓: [#38](https://github.com/illuwa-soft/paseo-plugins/issues/38) · 지도: [#37](https://github.com/illuwa-soft/paseo-plugins/issues/37)
조사일: 2026-12-03 · 대상 호스트: macmini, `paseo --version` = `0.18.1`

## 출처 약어

| 약어 | 위치 |
| --- | --- |
| `PLUGIN` | `~/.local/share/paseo-host/npm/node_modules/@getpaseo/plugin/dist/` (0.18.1) |
| `CLIENT` | `~/.local/share/paseo-host/npm/node_modules/@getpaseo/client/dist/` (0.18.1) |
| `PROTO` | `~/.local/share/paseo-host/npm/node_modules/@getpaseo/protocol/dist/` (0.18.1) |
| `SERVER` | `~/.local/share/paseo-host/npm/node_modules/@getpaseo/server/dist/server/server/` (0.18.1, daemon 구현) |
| `DOC-AGENTS` | https://paseo.sh/docs/sdk/agents (`.md` 원문) |
| `DOC-REF` | https://paseo.sh/docs/plugins/reference (`.md` 원문) |
| `IM` | https://github.com/ClarePhang/paseo-im 커밋 `bfc4fd29c732` (paseo.sh/plugins/clarephang/im 이 표시하는 버전) |
| `SKILL` | `~/.agents/skills/paseo-plugin/SKILL.md` |

## 요약

- **`context.paseo`는 server 진입 함수에 없다.** `PluginServerContext`에는 `paseo` 필드가 없고, RPC handler·subscription handler·hook의 두 번째 인자 `{ paseo }`로만 받는다. 셋 다 프로세스당 하나인 같은 `PaseoApi` 인스턴스다. 타이머나 HTTP 요청처럼 handler 밖에서 쓰려면 첫 handler/hook 호출에서 붙잡아 둬야 한다(firstmate 방식).
- **agent 생성**: `paseo.agents.create({ config: { provider: "codex/<model>", modeId: "auto" }, cwd, labels: { "market.assignment": id }, title, prompt })`. `provider`는 반드시 `provider/model` 형식이다. 아니면 SDK가 예외를 던진다.
- **label 검색**: `paseo.agents.list({ filter: { labels: { "market.assignment": id } } })`. 매칭은 daemon이 한다. SDK에는 label을 바꾸거나 지우는 API가 없다.
- **상태**: `"initializing" | "idle" | "running" | "error" | "closed"`. `ref(id).refresh()` 뒤 `handle.status`로 읽고, `waitForFinish()`/`run()`은 `idle | error | permission | timeout`를 돌려준다.
- **메시지 보내기**: `paseo.agents.ref(id).send(text, { activeTurnBehavior })`. 값은 `interrupt | steer | queue`다.
- **데이터 디렉터리 API는 없다.** 관례는 `$PASEO_HOME/plugin-data/<plugin-id>/`이고, 이 저장소의 모든 플러그인과 `IM`이 이 경로를 쓴다. 설정은 `registerSettings`가 `$PASEO_HOME/plugin-settings/<plugin-id>/<settings-id>.json`(0600)에 저장한다. 플러그인을 제거하면 설정은 지워지고 `plugin-data/`는 그대로 남는다.
- **알림**: `server.notifications.send({ title, body, key?, open?, data? }) → Promise<{status:"sent",notificationId} | {status:"deduplicated"} | {status:"rate_limited"}>`. 0.18부터 있다.
- **HTTP 포트**: subprocess는 일반 Node 프로세스라서 `node:http`의 `createServer().listen()`을 그대로 쓸 수 있다. cleanup에서 `close()`와 `closeAllConnections()`를 불러야 한다. 안 닫으면 2초 뒤 SIGTERM, 다시 2초 뒤 SIGKILL을 받는다.
- **rbw**: subprocess는 daemon 환경을 그대로 상속한다(`fork`에 `env`를 넘기지 않음). 이 호스트의 PATH에는 `/opt/homebrew/bin`이 있어 `rbw`를 찾을 수 있고, 같은 환경으로 실행한 `rbw unlocked`는 exit 0이었다(조사 시점).

---

## 1. `paseo` SDK를 얻는 위치

- `PluginHandlerContext { paseo: PaseoApi }`: `PLUGIN/server/contracts.d.ts:10-12`
- `PluginServerContext`의 필드는 `registerSettings`, `handle`, `registerProvider`, `registerUsageSource`, `registerWorktreeManager`, `notifications`와 hook 등록(`addHook`/`on`/`before`)뿐이다. **`paseo` 필드는 없다**: `PLUGIN/server/contracts.d.ts:37-50`
- hook context도 `{ paseo, signal }`이다: `PLUGIN/server/lifecycle.d.ts:5-8`
- 구현을 보면 worker가 `initialize` 안에서 `paseo = createPaseoApi(daemonClient)`로 한 번 만든 뒤 `contribute(...)`를 부른다. RPC handler(`SERVER/plugins/plugin-process.js:724` `registered.handler(input, { paseo })`), subscription(`SERVER/plugins/subscription-handlers.js:63`), hook(`SERVER/plugins/lifecycle/index.js:330-344`)은 모두 이 인스턴스를 넘겨받는다. 초기화 코드는 `SERVER/plugins/plugin-process.js:401-433`에 있다.
- 문서도 같은 내용이다. "Backend handlers receive the same `PaseoApi` as `{ paseo }`. Their connection belongs to the subprocess and closes when the plugin stops."(`DOC-REF` "Add plugin-specific backend behavior")

**handler 밖에서 쓰는 방법(근거가 있는 두 가지):**

1. **첫 handler/hook에서 붙잡기**: firstmate는 `agent.turn.before`/`agent.turn.after` hook과 RPC handler가 올 때마다 `remember(context.paseo)`로 저장하고, 타이머에서 그 값을 쓴다(`firstmate/server/watch-service.ts:57-80`, `firstmate/index.server.ts:80-81`). 단점은 hook이나 RPC가 한 번도 오지 않으면 `paseo`가 계속 null이라는 점이다.
2. **daemon에 직접 접속하기**: `IM`은 `paseo.pid`와 `local-credential`을 읽어 별도 `DaemonClient` WebSocket을 연다(`IM server/daemon.ts:34-80`, `server/manager.ts:128-150`). 공개 API가 아니라 내부 구현에 의존하므로 버전이 바뀌면 깨질 수 있다.
3. **미확인**: contribute 시점에 handler 없이 `paseo`를 얻는 공식 방법은 0.18.1 타입과 문서 어디에서도 찾지 못했다.

## 2. agent 만들기·찾기·상태·메시지

### 생성

`PaseoAgentActions.create(options: PaseoAgentCreateOptions): Promise<PaseoAgentHandle>`: `CLIENT/index.d.ts:394-409`

`PaseoAgentCreateOptions`(`CLIENT/index.d.ts:192-219`)의 주요 필드:

| 필드 | 형식 | 비고 |
| --- | --- | --- |
| `config.provider` | `string` | **`provider/model` 형식이어야 한다**(`CLIENT/index.d.ts:177`). `parseProviderModel`이 `/`가 없으면 `Expected config.provider in "provider/model" format` 예외를 던진다(`CLIENT/index.js:555-564`). |
| `config.modeId` | `string?` | codex 모드는 `auto`(Default Permissions), `auto-review`, `full-access`다(`mcp__paseo__list_providers`, 2026-12-03 이 호스트). |
| `config.thinkingOptionId`, `options`, `systemPrompt`, `toolPolicy`, `mcpServers` | | `CLIENT/index.d.ts:176-191` |
| `cwd` | `string` | 필수다(workspace handle의 `agents.create`에서는 빠진다: `CLIENT/index.d.ts:220`). |
| `labels` | `Record<string,string>?` | 예: `{ "market.assignment": "<id>" }`. |
| `title`, `prompt`, `env`, `metadata`, `background`, `parent`, `idempotencyKey`, `outputSchema` | | `prompt`는 daemon 요청의 `initialPrompt`로 바뀐다(`CLIENT/index.js:33-59`). |

예(`DOC-AGENTS` "Run an initial prompt"를 바탕으로 이 티켓 값을 넣음):

```ts
const agent = await paseo.agents.create({
  config: { provider: "codex/<model>", modeId: "auto" },
  cwd: "/abs/workdir",
  title: `market ${assignmentId}`,
  labels: { "market.assignment": assignmentId },
  prompt,
});
```

workspace 안에 만들려면 `paseo.workspaces.open(cwd)`로 handle을 얻고 `workspace.agents.create({...})`를 부른다(`firstmate/server/mate.ts:135-148`, `CLIENT/index.d.ts:107-118,164`).

### label로 찾기

- `paseo.agents.list({ filter: { labels: {...} }, page: { limit, cursor } })`: `CLIENT/index.d.ts:401`. filter 스키마는 `labels`, `statuses`, `includeArchived`, `requiresAttention`, `includeBackground` 등이다(`PROTO/messages.js:809-819`). `page.limit` 최댓값은 200이다(`PROTO/messages.js:1133-1150`).
- "The daemon does the matching"(`DOC-AGENTS` "Find agents by label").
- 페이지를 끝까지 돌며 archived를 걸러내는 구현 예: `firstmate/server/fleet.ts:52-67`.
- **label 수정 API 없음**: 프로토콜에는 `update_agent_request { labels }`가 있지만(`PROTO/messages.js:836-842`) `PaseoAgentHandle`에는 label setter가 없다(`CLIENT/index.d.ts:326-393`). firstmate 주석도 "the SDK cannot take a label off"라고 적어 두었다(`firstmate/server/fleet.ts:72-75`). 바뀌는 상태는 label 대신 `setMetadata`(`CLIENT/index.d.ts:375`)나 플러그인 JSON 파일에 두는 편이 맞다.
- CLI 확인: `paseo ls --label key=value`.

### 상태 읽기

- 생명주기 상태: `["initializing","idle","running","error","closed"]`(`PROTO/agent-lifecycle.js:1-7`, `PLUGIN/contracts.d.ts:67`).
- `ref(id)`는 daemon에 접속하지 않는다. `refresh()` 전까지는 모든 필드가 `null`이고, 없는 agent면 `refresh()`가 `null`을 돌려준다(`DOC-AGENTS` "Continue an agent by ID", "Read the current state"). 반면 firstmate는 daemon이 없는 id에 "Agent not found" 오류를 던진다고 관찰했다(`firstmate/server/fleet.ts:87-105`). 두 경우를 모두 처리해야 한다.
- `handle.status`, `pendingPermissions`, `activeTurn`, `lastError`, `archivedAt` 등은 `CLIENT/index.d.ts:336-356`에 있다.
- `waitForFinish(timeoutMs?)`/`run(text, opts)`의 결과: `{ status: "idle"|"error"|"permission"|"timeout", final, error, lastMessage }`(`CLIENT/daemon-client.d.ts:627-632`). timeout이 나도 agent는 취소되지 않는다(`DOC-AGENTS`).
- 이벤트 방식으로 받으려면 `agent.turn.after` hook을 쓴다. payload는 `{ agent, turnId, outcome: completed|failed|canceled }`이고 대기하지 않는다(non-waiting)(`PLUGIN/server/lifecycle.d.ts:153-166, 252-339`).

### 기존 agent에 메시지 보내기

- `paseo.agents.ref(id).send(text, options?)`: `CLIENT/index.d.ts:366`. fire-and-forget이며, 결과가 필요하면 `run()`을 쓴다(`DOC-AGENTS`).
- `SendMessageOptions.activeTurnBehavior`: `interrupt | steer | queue`. "Agent sources default to queue … Human sources default to interrupt and cannot queue"(`CLIENT/daemon-client.d.ts:190-205`, `PROTO/messages.js:1101-1103`). `messageId`로 중복을 막을 수 있다.
- 실제 사용 예: `send(text, { activeTurnBehavior: "steer" })`(`firstmate/server/send.ts:24-31`). 플러그인 subprocess가 "agent source"와 "human source" 중 어느 쪽으로 분류되는지, 따라서 기본값이 무엇인지는 **미확인**이다. 명시적으로 지정하는 편이 안전하다.

## 3. 데이터 디렉터리와 settings

### 데이터 디렉터리

- **Paseo가 정한 데이터 디렉터리 API는 없다.** `PluginServerContext`에 경로 필드가 없고(`PLUGIN/server/contracts.d.ts:37-50`), `@getpaseo/*` 0.18.1 dist 전체에서 `plugin-data` 문자열이 나오지 않는다(grep 결과 0건).
- 관례 경로는 `$PASEO_HOME/plugin-data/<plugin-id>/`다. `PASEO_HOME`이 없으면 `~/.paseo`를 쓴다.
  - 이 저장소: `launchd-jobs/server/data-dir.ts:17-25`, `github-board/server/data-dir.ts:17-25`(id는 `illuwa-github-board`), firstmate(`firstmate/server/watch-service.ts`의 `pluginDir()`).
  - `IM`: `server/paths.ts:4-6`은 `join(paseoHome, "plugin-data", "paseo-im")`이고, 비밀값은 그 아래 `secrets/<id>.json`(0600)에 둔다(`IM server/paths.ts:15-22`, OVERVIEW: "Credentials live in 0600 files under the plugin data directory").
- 이 경로를 쓰는 이유: `$PASEO_HOME/plugins/<id>/`는 `paseo plugin remove`가 통째로 지우고, `plugin-data/`는 Paseo가 건드리지 않는다(`launchd-jobs/server/data-dir.ts:1-11`).
- 이 호스트에서 subprocess의 `PASEO_HOME`은 `/Users/cinos81/.paseo`다(실행 중인 plugin 프로세스 pid 24956의 환경에서 확인).

### settings 저장

- 정의: `defineSettings({ id, scope: "host"|"device", version, schema, migrate? })`(`PLUGIN/settings.d.ts:3-11`). server에서 `server.registerSettings(def)`를 부르면 `{ read(), subscribe(listener) }`가 돌아온다(`PLUGIN/server/contracts.d.ts:24-38`).
- server는 `scope: "host"`만 받는다. `"device"`이면 "Device settings belong to the client" 예외가 난다(`SERVER/plugins/settings/index.js:31-32`).
- 저장 경로: `settingsDirectory = <paseoHome>/plugin-settings`(`SERVER/bootstrap.js:373`), plugin마다 `path.join(settingsDirectory, pluginId)`(`SERVER/plugins/runtime.js:843-844`), 문서마다 `<settings-id>.json`이고 원자적으로 쓰며 mode `0o600`이다(`SERVER/plugins/settings/index.js:142-146`). 파일 내용은 `{ version, values }` envelope다(`SERVER/plugins/settings/index.js:6`).
- 수명: 데몬 재시작, reload, disable, 업데이트 뒤에도 남는다. **플러그인을 제거하면 삭제된다**(`DOC-REF` "Persisted values", 구현은 `SERVER/plugins/index.js:440-444`, `SKILL:500`).
- 문서는 "These documents are ordinary host-side JSON, not a credential vault."라고 한다(`DOC-REF`). 따라서 `aat_`/`whsec_` 토큰은 settings에 두지 않는다. #37의 결정대로 `rbw`로 읽는다.

### client 설정 화면 ↔ server

- 화면 등록: `client.addSettingsScreen({ id, title, icon, Component })`(`PLUGIN/client/contracts.d.ts:198, 238-243`). Settings → Plugins의 톱니 버튼으로 열린다(`DOC-REF` "Settings screens").
- 값 주고받기:
  1. **settings 문서**: client에서 `useSettings(def)`를 쓰면 `loading|error|invalid|ready` 상태와 `save(values, revision)`, `reset()`, `reload()`가 생긴다(`PLUGIN/client/index.d.ts:18`, `PLUGIN/client/contracts.d.ts:346-366`). server에서는 `registerSettings(def)`가 settings RPC(`settingsRpc(id)`의 read/write/reset, `PLUGIN/settings.d.ts:32-69`)를 자동으로 등록한다(`SERVER/plugins/plugin-process.js` `registerSettings`, 47-55행 부근). server는 `subscribe()`로 저장 후 새 `ready` 상태를 받는다. revision이 맞지 않으면 쓰기가 거부된다(낙관적 동시성).
  2. **임의 RPC**: `shared/`에 `defineRpc({ name, input, output })`을 두고, server에서 `server.handle(contract, handler)`, client에서 `useRpc(contract)`로 부른다(`DOC-REF` "Add plugin-specific backend behavior", `PLUGIN/client/rpc-context.d.ts:15`). 토큰 연결 상태, rbw 잠금 상태, 포트 상태처럼 settings가 아닌 값은 이 방식으로 보여 준다.
- 같은 패턴을 쓰는 예: herald(`herald/shared/settings.ts:26-30`, `herald/index.server.ts:55`), firstmate(`firstmate/index.server.ts:157`), `IM`(`index.server.ts:29-33`의 `settings.read()` 폴백).

## 4. `server.notifications.send()`

타입(`PLUGIN/server/notifications.d.ts:1-33`):

```ts
type PluginNotificationOpenTarget =
  | { type: "agent"; agentId: string }
  | { type: "workspace"; workspaceId: string }
  | { type: "screen"; screenId: string; params?: Record<string, string> };

interface PluginNotificationSendInput {
  title: string;
  body: string;
  key?: string;                       // 같은 플러그인에서 60초 안에 같은 key를 보내면 deduplicated
  open?: PluginNotificationOpenTarget;
  data?: Record<string, JsonValue>;   // <= 1024 UTF-8 bytes, client.onNotificationOpen으로 전달
}

type PluginNotificationSendResult =
  | { status: "sent"; notificationId: string }
  | { status: "deduplicated" }
  | { status: "rate_limited" };

interface PluginNotifications {
  send(input: PluginNotificationSendInput): Promise<PluginNotificationSendResult>;
}
```

- 한도(`SERVER/plugins/notifications.js:2-11`, `DOC-REF` "Send input and limits"): title 160자, body 500자(넘으면 잘림), key 128자, open/data 각 1024 bytes(넘으면 reject), dedup 60초, token bucket은 burst 10에 6초마다 1개씩 채워진다.
- **Requires Paseo 0.18**(`DOC-REF` "Notifications"). 이 저장소의 기존 플러그인은 `@getpaseo/plugin` devDependency가 0.10.2~0.17.3에 고정되어 있다. near-market은 `0.18.1` 타입과 `requirements.paseo: ">=0.18.0"`이 필요하다.
- RPC handler, hook, 백그라운드 watcher 어디에서나 부를 수 있다(`DOC-REF`). `server.notifications`는 contribute 시점의 `server` 객체에 있으므로 1장의 `paseo` 문제와 달리 붙잡아 둘 필요가 없다.
- 사용자는 Settings → Notifications에서 끌 수 있다. `sent`가 와도 사용자 기기에서 음소거되었을 수 있다(`DOC-REF`).

## 5. subprocess 안의 HTTP 포트와 cleanup 수명주기

### 실행 모델

- `index.server.ts`가 있으면 daemon이 subprocess를 `fork(plugin-process.js, [], { execArgv, serialization: "advanced", stdio: ["ignore","pipe","pipe","ipc"] })`로 띄운다(`SERVER/plugins/runtime.js:117-123`). `env`와 `cwd`를 넘기지 않으므로 둘 다 daemon worker 값을 상속한다.
- Node API를 그대로 쓸 수 있다. "Backend contributions run in a daemon subprocess with Node access to the host machine."(`DOC-REF` "Server runtime"). 그래서 `node:http`의 `createServer`/`listen`이 막혀 있지 않다. 포트 바인딩을 제한하는 코드는 `SERVER/plugins/`에서 찾지 못했다.

### 정지 순서(구현 기준)

1. daemon이 `{ type: "shutdown" }`을 보낸다(`SERVER/plugins/runtime.js:1257`).
2. worker의 `shutdown()`은 paseo dispose 시작 → hook·agent tool·subscription 해제 → 대기 중인 notification reject → **contribute가 돌려준 cleanup을 await** → provider 연결 종료 → daemonClient close → `channel.disconnect()` 순서로 진행한다(`SERVER/plugins/plugin-process.js:457-490`).
3. daemon은 프로세스 `close`를 기다린다. 2초(`SOFT_SHUTDOWN_TIMEOUT_MS = 2000`, `runtime.js:36`) 안에 끝나지 않으면 SIGTERM, 다시 2초 뒤 SIGKILL을 보낸다(`SERVER/plugins/runtime.js:1258-1265`).
4. IPC 채널이 비정상으로 끊기면(daemon 크래시 등) subprocess가 `process.exit(0)`으로 스스로 끝난다(`SERVER/plugins/plugin-process.js:835-837`). 고아 프로세스가 포트를 계속 잡고 있는 일은 이 경로에서는 생기지 않는다.

**결론**: 열린 `http.Server`가 이벤트 루프를 잡고 있으면 정상 shutdown 뒤에도 프로세스가 끝나지 않아 약 2초 뒤 SIGTERM을 받는다. cleanup에서 `server.close()`와 `server.closeAllConnections()`를 부르고 close 콜백까지 await해야 한다. cleanup은 async여도 된다(`DOC-REF` "Entry point and cleanup", `SKILL:165`).

### 비교

- **`IM`(clarephang/im)**: WeCom self-built app 콜백 서버가 기본 `127.0.0.1:30987`에서 listen한다(`IM server/channels/wecom-app/callback.ts:76`). `start()`는 `listening`/`error` 이벤트를 기다리고 실패하면 `close()`한다(114-136행). `stop()`은 `close(cb)`, `closeAllConnections?.()`, close 대기 순서다(138-147행). 진입 cleanup은 `void manager.stop()`이라 await하지 않는다(`IM index.server.ts:49-53`). 문서에 따르면 외부 콜백은 "publicly reachable callback base URL"이 필요하고, 즉 터널이나 리버스 프록시는 플러그인 밖에서 준비한다.
- **`launchd-jobs`**: 포트도 타이머도 없다. cleanup은 `() => {}`이다(`launchd-jobs/index.server.ts:45-47`).
- **`github-board`**: 포트가 없다. `execFile("gh", ...)`만 쓴다(`github-board/server/board.ts:262`, `github-board/server/org-board.ts:59`).
- **미확인**: reload할 때 이전 프로세스가 포트를 놓기 전에 새 프로세스가 listen을 시도할 수 있는지. 제거 경로는 stop을 await한 뒤 정리한다(`SERVER/plugins/index.js:430-444`). reload 경로가 같은 순서를 지키는지는 확인하지 않았다. `EADDRINUSE`가 나면 재시도하도록 만들어 두는 편이 안전하다.

## 6. subprocess에서 `rbw` 호출 가능 여부

- subprocess는 daemon worker의 환경을 상속한다(5장 `fork` 옵션). 이 호스트의 daemon은 launchd `click.illuwa.paseo`(`~/Library/LaunchAgents/click.illuwa.paseo.plist`)로 실행되며, plist의 `EnvironmentVariables.PATH`는 `/Users/cinos81/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`이다.
- 실행 중인 plugin subprocess(pid 24956, 부모 `Paseo Daemon` 58184)의 환경 변수 **이름**: `HOME LOGNAME PATH PASEO_HOME SHELL SSH_AUTH_SOCK TMPDIR USER XPC_* NODE_CHANNEL_*` 외 몇 개. 값은 PATH가 위 plist와 같고 `PASEO_HOME=/Users/cinos81/.paseo`다. cwd는 `/Users/cinos81/.local/share/paseo-host`다.
- `rbw`는 `/opt/homebrew/bin/rbw`(1.15.0)에 있어 PATH로 찾을 수 있다. 같은 변수(HOME, USER, TMPDIR, PATH)만 남긴 `env -i` 환경에서 `rbw unlocked`가 exit 0이었다(2026-12-03, rbw-agent 잠금 해제 상태). rbw-agent 소켓은 같은 사용자, 같은 `TMPDIR`에서 접근 가능하다.
- 호출 방법: `@getpaseo/plugin/server`의 `execCommand(command, args, { env, timeout, signal })`(`PLUGIN/server/process.d.ts:3-16, 49`)이나 `node:child_process`의 `execFile`을 쓴다(github-board 방식). "The caller owns env."(`PLUGIN/server/process.d.ts:44`)
- **주의 / 미확인**:
  - rbw-agent가 잠겨 있으면 `rbw get`이 pinentry로 잠금 해제를 시도한다. launchd 아래 GUI 없는 subprocess에서 pinentry가 어떻게 동작하는지(실패, 대기, GUI 창 표시)는 확인하지 않았다. #37의 fail-closed 결정에 맞추려면 먼저 `rbw unlocked`(exit≠0이면 잠김)로 확인하고, 잠겨 있으면 `rbw get`을 부르지 말고 알림을 보내는 순서가 안전하다.
  - 이 결과는 이 호스트의 launchd PATH에 따른 것이다. Desktop 앱이 관리하는 daemon이나 다른 호스트에서는 PATH가 다를 수 있다(`paseo daemon status --json`의 `desktopManaged: false`).
  - `~/.local/bin/rbw-env` 래퍼도 같은 PATH에 있다. 래퍼가 하는 일은 이 조사의 범위 밖이다.

## 7. near-market 구현에 바로 쓸 체크리스트

1. `package.json` devDependencies의 `@getpaseo/{plugin,client,protocol}`을 `0.18.1`로, `paseo-plugin.json`을 `requirements.paseo: ">=0.18.0"`으로 둔다(알림 때문).
2. `paseo` 핸들: webhook 요청과 polling 타이머가 handler 밖에서 돌기 때문에, 첫 RPC나 hook에서 붙잡는 것만으로는 부족할 수 있다. 설정 화면이 열릴 때 호출되는 RPC, `agent.*` hook, `IM`식 직접 접속 중 무엇을 쓸지 정해야 한다(R-후속 결정 대상).
3. agent: `provider: "codex/<model>"`, `modeId: "auto"`, `labels: { "market.assignment": id }`. label은 바꿀 수 없으므로 바뀌는 상태는 JSON 상태 파일(`$PASEO_HOME/plugin-data/near-market/`)에 둔다.
4. 설정: `defineSettings({ scope: "host" })` + `addSettingsScreen` + `useSettings`. 토큰은 settings에 넣지 않는다.
5. HTTP: cleanup에서 `close`, `closeAllConnections`, close 대기를 한다. 2초를 넘기면 SIGTERM을 받는다.
6. 알림: `key`로 60초 dedup을 하고, `rate_limited` 결과를 처리한다.
