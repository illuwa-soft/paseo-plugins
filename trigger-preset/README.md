# 모델 프리셋

팩토리가 새로 시작하는 세션의 모델을 바꾸는 Paseo 플러그인과 `trigger-preset` CLI다. 프리셋은
[`trigger-presets.yml`](trigger-presets.yml)에 있다.

| 프리셋 | 구현·이슈 담당(owner) | 리뷰·PR 담당(review) |
| --- | --- | --- |
| `claude` | Claude Sonnet | Claude Opus |
| `glm` | GLM 5.3 Flash | GLM 5.4 |
| `normal` | GLM 5.3 Flash | GLM 5.4 (provider 기본 사고 수준) |

`normal`의 리뷰는 사고 수준을 정하지 않아 provider 기본값을 쓴다. 나머지 GLM의 사고 수준은 `medium`이며 Z.ai는 이를 `high`로 [변환해 처리한다](https://docs.z.ai/devpack/latest-model).

## 플러그인

사이드바의 **모델 프리셋** 화면에서 지금 프리셋을 보고 전환한다. 전환 버튼을 누르면 `paseo hub deploy --dry-run`으로 검증한 뒤
바뀌는 트리거를 보여 주고, 확인 창의 **전환**을 누르면 운영 Hub에 deploy한다. 그 클릭이 사람의 승인이다.

- 바뀐 트리거 파일만 deploy한다. 프리셋이 바꾸는 값은 `run.agent`뿐이다.
- 전환 전 export를 `~/paseo-hub-backups/<UTC 시각>-trigger-preset/`에 남긴다.
- 미리보기 뒤에 Hub 트리거가 바뀌었으면 전환을 거절한다.
- deploy 뒤 다시 export해 프리셋이 맞는지, `enabled` 값이 그대로인지 확인한다.
- 화면과 전환은 `enabled: true`인(또는 `enabled`가 없는) 트리거만 다룬다. 꺼진 트리거는 보이지 않고 바뀌지 않는다.
- 화면 아래에 이 데몬(macmini)에 저장된 Paseo 에이전트 프로필을 읽기 전용으로 보여 준다. 프리셋 전환은 프로필을 바꾸지 않는다.
- Hub 로그인은 `paseo` CLI에 저장된 것을 쓴다. 플러그인은 키를 읽지 않는다.

이미 실행 중인 세션은 바뀌지 않는다. 화면의 **이전 모델로 살아 있는 세션**에서 찾을 수 있다.

[`illuwa-soft/paseo-hub`](https://github.com/illuwa-soft/paseo-hub)의 `.paseo/triggers/*.yml`과 다른 프리셋을 쓰면 다음 저장소 deploy가 YAML 값으로 되돌린다(paseo-hub#288).
그 프리셋을 오래 쓰려면 YAML도 같은 값으로 바꾸는 PR을 낸다.

## CLI

Python 3.9 이상의 표준 라이브러리만 쓴다. Hub를 호출하지 않고 export 사본만 읽고 쓴다.

```sh
scripts/trigger-preset status --from <export 디렉터리>
scripts/trigger-preset apply <프리셋> --from <export 디렉터리> --out <새 디렉터리>
scripts/trigger-preset apply <프리셋> --from <export 디렉터리> --check   # 0 일치, 1 불일치, 2 오류
scripts/trigger-preset sessions <프리셋>                              # 이전 모델로 살아 있는 담당 세션
```

플러그인 없이 전환하려면 다음 순서를 따른다. **deploy는 dry-run 결과를 본 사람이 승인한 뒤에만 실행한다.**
`paseo hub deploy`는 현재 디렉터리의 `.paseo/triggers/*.yml`을 이름 단위로 덮어쓰며 Hub에만 있는 트리거를 지우지 않는다.

```sh
R=~/works/paseo-plugins/trigger-preset
B=~/paseo-hub-backups/$(date +%Y%m%d-%H%M)
paseo hub export "$B" --hub https://paseo-hub.illuwa.click
W=$(mktemp -d)
"$R/scripts/trigger-preset" apply <프리셋> --from "$B" --out "$W/out"
mkdir -p "$W/.paseo/triggers" && cp "$W"/out/*.yml "$W/.paseo/triggers/"
cd "$W"
paseo hub deploy --hub https://paseo-hub.illuwa.click --dry-run
# 사람 승인 뒤
paseo hub deploy --hub https://paseo-hub.illuwa.click
A=$B-after
paseo hub export "$A" --hub https://paseo-hub.illuwa.click
"$R/scripts/trigger-preset" apply <프리셋> --from "$A" --check
diff <(cd "$B" && grep -H '^enabled:' *.yml | sort) <(cd "$A" && grep -H '^enabled:' *.yml | sort)
```

되돌리기는 paseo-hub README의 [복구 런북](https://github.com/illuwa-soft/paseo-hub#트리거-백업복구프리셋-전환)에 백업 디렉터리를 넣어 실행한다.

`sessions`는 `software-factory.target`과 `issue-state` 또는 `pr-state` 라벨이 있는 세션만 본다. 실행 기록부를 쓰는
`implement`·`code-review` 세션은 이 라벨이 없으므로 `paseo-ledger list claims --state held`로 확인한다.

`trigger-presets.yml`과 트리거의 `run.agent`는 블록·flow mapping과 단순 스칼라만 지원하며 YAML anchor·alias·tag는 거부한다.
허용하는 provider·mode는 `claude`·`auto`, `claude`·`bypassPermissions`, `glm-hub`·`bypassPermissions`다.
