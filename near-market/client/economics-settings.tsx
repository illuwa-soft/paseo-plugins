import { useState } from "react";
import { Text } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { economicsSettings, type Economics } from "../shared/economics";
import { economicsDraft, economicsPayload, type EconomicsDraft, type RateDraft } from "./inputs-form";

const rateKindOptions = [{ value: "token", label: "토큰" }, { value: "container", label: "컨테이너" }] as const;

function Editor({ values, save, saving, error }: { values: Economics; save: (value: Economics) => void; saving: boolean; error: string | null }) {
  const [draft, setDraft] = useState<EconomicsDraft>(() => economicsDraft(values));
  const [errors, setErrors] = useState<string[]>([]);
  const update = (patch: Partial<EconomicsDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const setRate = (index: number, patch: Partial<RateDraft>) => update({ rates: draft.rates.map((rate, position) => position === index ? { ...rate, ...patch } : rate) });
  function submit() {
    const payload = economicsPayload(draft);
    if (!payload.ok) { setErrors(payload.errors); return; }
    setErrors([]);
    save(payload.value);
  }
  return <SettingsSection title="단가·용량">
    <SettingsCard>
      <SettingsRow label="보드 수집 run마다 이 값을 복사해 둡니다" hint="바꾼 값은 다음 보드 수집 run부터 실수령 계산에 쓰입니다. 금액은 소수 6자리까지, 반올림하지 않습니다." />
      <SettingsInput label="단가표 버전" initialValue={draft.costTableVersion} onChangeText={(costTableVersion) => update({ costTableVersion })} />
      <SettingsInput label="공통 시간단가 (USDC/시간)" initialValue={draft.hourlyRate} onChangeText={(hourlyRate) => update({ hourlyRate })} />
      <SettingsInput label="선정 기간 가용 시간" hint="비워 두면 모든 후보의 용량이 보류됩니다" initialValue={draft.availableHours} onChangeText={(availableHours) => update({ availableHours })} />
      <SettingsInput label="컨테이너 한도 (단가표 단위)" initialValue={draft.containerLimit} onChangeText={(containerLimit) => update({ containerLimit })} />
    </SettingsCard>
    {draft.rates.map((rate, index) => <SettingsCard key={index}>
      <SettingsInput label="단가 id" initialValue={rate.id} onChangeText={(id) => setRate(index, { id })} />
      <SettingsSelect label="종류" value={rate.kind} options={rateKindOptions} onValueChange={(kind) => setRate(index, { kind })} />
      <SettingsInput label="이름" initialValue={rate.label} onChangeText={(label) => setRate(index, { label })} />
      <SettingsInput label="단위 (예: 1M 입력 토큰, 컨테이너 시간)" initialValue={rate.unit} onChangeText={(unit) => setRate(index, { unit })} />
      <SettingsInput label="단위당 USDC" initialValue={rate.price} onChangeText={(price) => setRate(index, { price })} />
      <SettingsAction label={`단가 ${index + 1}`} actionLabel="단가 삭제" onPress={() => update({ rates: draft.rates.filter((_, position) => position !== index) })} />
    </SettingsCard>)}
    <SettingsCard>
      <SettingsAction label={`단가 ${draft.rates.length}개`} actionLabel="단가 추가"
        onPress={() => update({ rates: [...draft.rates, { id: `rate-${draft.rates.length + 1}`, kind: "token", label: "", unit: "", price: "" }] })} />
      <SettingsAction label="설정 저장" actionLabel={saving ? "저장 중…" : "저장"} disabled={saving} error={errors.length > 0 ? errors.join("\n") : error} onPress={submit} />
    </SettingsCard>
  </SettingsSection>;
}

/** Host settings for the hourly rate, the rate table and capacity limits used by the net payout ranking. */
export function EconomicsSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(economicsSettings);
  if (settings.status !== "ready") {
    return <Text style={{ color: theme.colors.foreground }}>{settings.status === "loading" ? "설정을 불러오는 중…" : "설정을 불러오지 못했습니다."}</Text>;
  }
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: 16, gap: 16 }}>
    <Editor key={settings.revision} values={settings.values} saving={settings.saving} error={settings.saveError}
      save={(value) => { if (settings.status === "ready") void settings.save(value, settings.revision); }} />
  </ScrollView>;
}
