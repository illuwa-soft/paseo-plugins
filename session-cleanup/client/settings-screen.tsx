import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import { type CleanupSettings, cleanupSettings, FIXED_PROTECTIONS } from "../shared/settings";

type NumberKey = "pinTtlHours" | "aiIdleMinutes" | "aiErrorHours" | "intervalMinutes";

const LIMITS: Record<NumberKey, { min: number; max: number }> = {
  pinTtlHours: { min: 1, max: 720 },
  aiIdleMinutes: { min: 1, max: 1440 },
  aiErrorHours: { min: 1, max: 720 },
  intervalMinutes: { min: 5, max: 1440 },
};

function parseNumber(text: string, key: NumberKey): number | null {
  const value = Number(text.trim());
  const { min, max } = LIMITS[key];
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

export function CleanupSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(cleanupSettings);
  const [drafts, setDrafts] = useState<Partial<Record<NumberKey, string>>>({});

  if (settings.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted }}>불러오는 중…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="설정 오류">
        <SettingsCard>
          <SettingsRow label="저장된 설정을 읽지 못했습니다" hint={String(settings.error)} />
          <SettingsAction label="기본값으로 되돌리기" actionLabel="초기화" onPress={() => void settings.reset()} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  const values = settings.values;
  const save = (patch: Partial<CleanupSettings>) => void settings.save({ ...values, ...patch }, settings.revision);
  const numberError = (key: NumberKey) => {
    const draft = drafts[key];
    if (draft === undefined || parseNumber(draft, key) !== null) return null;
    return `${LIMITS[key].min}~${LIMITS[key].max} 사이 정수`;
  };
  const dirty = (Object.keys(drafts) as NumberKey[]).some((key) => drafts[key] !== String(values[key]));
  const valid = (Object.keys(drafts) as NumberKey[]).every((key) => numberError(key) === null);
  const saveNumbers = () => {
    const patch: Partial<CleanupSettings> = {};
    (Object.keys(drafts) as NumberKey[]).forEach((key) => {
      const parsed = parseNumber(drafts[key] ?? "", key);
      if (parsed !== null) patch[key] = parsed;
    });
    void settings.save({ ...values, ...patch }, settings.revision).then((ok) => {
      if (ok) setDrafts({});
    });
  };
  const numberInput = (key: NumberKey, label: string, hint: string, disabled = false) => (
    <SettingsInput
      key={`${key}:${settings.revision}`}
      label={label}
      hint={hint}
      error={numberError(key)}
      initialValue={String(values[key])}
      disabled={disabled}
      onChangeText={(text) => setDrafts((current) => ({ ...current, [key]: text }))}
    />
  );

  return (
    <>
      <SettingsSection title="동작">
        <SettingsCard>
          <SettingsSelect
            label="모드"
            hint="미리보기는 계획만 기록하고 아무것도 보관하지 않습니다. 실행은 예약 시각마다 실제로 보관·재개합니다."
            value={values.mode}
            options={[
              { label: "미리보기 (보관 안 함)", value: "preview" },
              { label: "실행 (실제 보관)", value: "execute" },
            ]}
            onValueChange={(mode) => save({ mode })}
          />
          {numberInput("intervalMinutes", "실행 간격(분)", "60이면 매시 정각에 실행합니다. 5~1440분.")}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="규칙">
        <SettingsCard>
          <SettingsSwitch
            label="고정 안 한 항목 TTL 보관"
            hint="고정하지 않은 워크스페이스의 유휴 에이전트와 빈 워크스페이스를 TTL이 지나면 보관합니다. 기준 시각은 생성·마지막 사용자 메시지이며 데몬이 갱신하는 lastActivityAt·updatedAt은 쓰지 않습니다."
            value={values.pinTtlEnabled}
            onValueChange={(pinTtlEnabled) => save({ pinTtlEnabled })}
          />
          {numberInput("pinTtlHours", "TTL(시간)", "기본 24시간.", !values.pinTtlEnabled)}
          <SettingsSwitch
            label="AI가 만든 유휴 에이전트 보관"
            hint="봇·Factory·Hub가 만든 에이전트가 유휴 상태로 지정 시간을 넘기면 보관합니다. 사람이 만든 에이전트는 이 규칙으로 보관하지 않습니다."
            value={values.aiIdleEnabled}
            onValueChange={(aiIdleEnabled) => save({ aiIdleEnabled })}
          />
          {numberInput("aiIdleMinutes", "AI 유휴 기준(분)", "기본 10분.", !values.aiIdleEnabled)}
          <SettingsSwitch
            label="AI가 만든 오류 에이전트 보관"
            hint="봇·Factory·Hub가 만든 에이전트가 오류 상태이고 생성이나 마지막 사용자 메시지에서 지정 시간이 지났으면 보관합니다. 고정 워크스페이스 안이어도 보관합니다. 사용량 한도 오류(재개 대상)와 사람 답을 기다리는 질문이 남은 에이전트는 보관하지 않습니다."
            value={values.aiErrorEnabled}
            onValueChange={(aiErrorEnabled) => save({ aiErrorEnabled })}
          />
          {numberInput("aiErrorHours", "AI 오류 기준(시간)", "기본 24시간.", !values.aiErrorEnabled)}
          <SettingsSwitch
            label="사용량 한도 해제 후 재개"
            hint="사용량 한도로 멈춘 최신 Factory 에이전트에 재설정 시각이 지나면 '계속'을 보냅니다(에이전트당 3회, 실행당 3개)."
            value={values.resumeEnabled}
            onValueChange={(resumeEnabled) => save({ resumeEnabled })}
          />
          <SettingsAction
            label="숫자 설정 저장"
            hint={valid ? "TTL·AI 유휴·오류 기준·실행 간격을 바꾼 뒤 누르세요." : "범위를 벗어난 값이 있습니다."}
            actionLabel="저장"
            disabled={!dirty || !valid || settings.saving}
            onPress={saveNumbers}
          />
          {settings.saveError ? <SettingsRow label="저장 실패" error={String(settings.saveError)} /> : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="항상 보호하는 항목 (변경 불가)">
        <SettingsCard>
          {FIXED_PROTECTIONS.map((item) => (
            <SettingsRow key={item.label} label={item.label} hint={item.hint} />
          ))}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
