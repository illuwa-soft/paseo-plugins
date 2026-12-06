import { useState } from "react";
import { Text } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { configSchema, configuredProfiles, preferences, settingsSchema, WEBHOOK_HOST, WEBHOOK_PORT, WEBHOOK_PUBLIC_ORIGIN, webhookPath, type Config } from "../shared/contracts";

function Editor({ values, save, remove, saving, error }: { values: Config; save: (value: Config) => void; remove?: () => void; saving: boolean; error: string | null }) {
  const [draft, setDraft] = useState(values);
  const parsed = configSchema.safeParse(draft);
  const fields = [
    ["handle", "Handle"], ["category", "카테고리"], ["bitwardenFolder", "Bitwarden 폴더"], ["bitwardenItem", "Bitwarden 항목 이름"],
    ["provider", "Provider"], ["model", "모델 (빈 값은 기본값)"], ["mode", "Mode"],
    ["webhookSecretItem", "Webhook signing secret 항목 이름 (같은 폴더)"],
  ] as const;
  return <SettingsSection title="설정">
    <SettingsCard>
      <SettingsSwitch label="Polling 사용" value={draft.enabled} onValueChange={(enabled) => setDraft({ ...draft, enabled })} />
      <SettingsSwitch label={`Webhook 수신 사용 (${WEBHOOK_HOST}:${WEBHOOK_PORT})`} value={draft.webhookEnabled} onValueChange={(webhookEnabled) => setDraft({ ...draft, webhookEnabled })} />
      {fields.map(([key, label]) => <SettingsInput key={key} label={label} initialValue={draft[key] ?? ""} onChangeText={(text) => setDraft((current) => ({ ...current, [key]: text }))} />)}
      <SettingsInput label="Polling 주기 (초, 30–3600)" initialValue={String(draft.pollSeconds)} onChangeText={(text) => setDraft((current) => ({ ...current, pollSeconds: Number(text) }))} />
      <SettingsAction label="비밀값은 호스트의 rbw에서만 읽습니다." hint="설정 화면을 한 번 연 뒤 호스트 연결이 준비됩니다. 잠금 해제는 호스트에서 rbw unlock을 실행하세요." actionLabel="저장" disabled={!parsed.success || saving} error={error ?? (!parsed.success ? "설정 값을 확인해 주세요." : null)} onPress={() => { if (parsed.success) save(parsed.data); }} />
      {remove && <SettingsAction label={`@${values.handle}`} actionLabel="연결 해제" disabled={saving} onPress={remove} />}
      <SettingsRow label="공개 웹훅 URL" hint={WEBHOOK_PUBLIC_ORIGIN + webhookPath(draft.handle)} />
    </SettingsCard>
  </SettingsSection>;
}

export function MarketSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (settings.status !== "ready") {
    return <Text style={{ color: theme.colors.foreground }}>{settings.status === "loading" ? "설정을 불러오는 중…" : "설정을 불러오지 못했습니다."}</Text>;
  }
  const profiles = configuredProfiles(settings.values);
  function persist(next: Config[]) {
    if (settings.status !== "ready") return;
    const parsed = settingsSchema.safeParse({ profiles: next });
    if (!parsed.success) { setError("이미 연결된 handle입니다."); return; }
    setError(null);
    void settings.save(parsed.data, settings.revision);
  }
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: 16, gap: 16 }}>
    {profiles.map((profile, index) => <Editor key={`${profile.handle}:${settings.revision}`} values={profile}
      saving={settings.saving} error={settings.saveError}
      save={(value) => persist(profiles.map((item, position) => position === index ? value : item))}
      remove={() => persist(profiles.filter((item) => item.handle !== profile.handle))} />)}
    {adding ? <Editor values={configSchema.parse({})} saving={settings.saving} error={settings.saveError}
      save={(value) => {
        if (profiles.some(({ handle }) => handle === value.handle)) { setError("이미 연결된 handle입니다."); return; }
        persist([...profiles, value]);
        setAdding(false);
      }} /> : <SettingsCard><SettingsAction label="NEAR Market 에이전트" actionLabel="프로필 연결" onPress={() => setAdding(true)} /></SettingsCard>}
    {error && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{error}</Text>}
  </ScrollView>;
}
