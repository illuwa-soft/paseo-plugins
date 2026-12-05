import { useState } from "react";
import { Text, View } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { configSchema, preferences, WEBHOOK_HOST, WEBHOOK_PORT, type Config } from "../shared/contracts";
import { phaseLabel, useMarketStatus } from "./status";

function Editor({ values, save, saving, error }: { values: Config; save: (value: Config) => void; saving: boolean; error: string | null }) {
  const [draft, setDraft] = useState(values);
  const parsed = configSchema.safeParse(draft);
  const fields = [
    ["handle", "Handle"], ["bitwardenFolder", "Bitwarden 폴더"], ["bitwardenItem", "Bitwarden 항목 이름"],
    ["provider", "Provider"], ["model", "모델 (빈 값은 기본값)"], ["mode", "Mode"],
    ["webhookSecretItem", "Webhook signing secret 항목 이름 (같은 폴더)"],
  ] as const;
  return <SettingsSection title="설정">
    <SettingsCard>
      <SettingsSwitch label="Polling 사용" value={draft.enabled} onValueChange={(enabled) => setDraft({ ...draft, enabled })} />
      <SettingsSwitch label={`Webhook 수신 사용 (${WEBHOOK_HOST}:${WEBHOOK_PORT})`} value={draft.webhookEnabled} onValueChange={(webhookEnabled) => setDraft({ ...draft, webhookEnabled })} />
      {fields.map(([key, label]) => <SettingsInput key={key} label={label} initialValue={draft[key]} onChangeText={(text) => setDraft((current) => ({ ...current, [key]: text }))} />)}
      <SettingsInput label="Polling 주기 (초, 30–3600)" initialValue={String(draft.pollSeconds)} onChangeText={(text) => setDraft((current) => ({ ...current, pollSeconds: Number(text) }))} />
      <SettingsAction label="비밀값은 호스트의 rbw에서만 읽습니다." hint="설정 화면을 한 번 연 뒤 호스트 연결이 준비됩니다. 잠금 해제는 호스트에서 rbw unlock을 실행하세요." actionLabel="저장" disabled={!parsed.success || saving} error={error ?? (!parsed.success ? "설정 값을 확인해 주세요." : null)} onPress={() => { if (parsed.success) save(parsed.data); }} />
    </SettingsCard>
  </SettingsSection>;
}

export function MarketScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  const status = useMarketStatus();
  const text = { color: theme.colors.foreground };
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 20, gap: 16 }}>
    <SettingsSection title="NEAR Market 상태"><SettingsCard>
      <View style={{ padding: 16, gap: 8 }}>
        <Text style={text}>{status.data ? phaseLabel(status.data.phase) : (status.isError ? "상태 조회 실패" : "연결 중")}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>마지막 조회: {status.data?.lastPollAt ? new Date(status.data.lastPollAt).toLocaleString() : "아직 없음"}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>다음 조회: {status.data?.phase === "disabled" ? "꺼짐" : status.data?.nextPollAt ? new Date(status.data.nextPollAt).toLocaleString() : "아직 없음"}</Text>
        {status.data?.webhook && <Text style={{ color: status.data.webhook.consecutiveFailures > 0 ? theme.colors.statusWarning : theme.colors.foregroundMuted }}>
          Webhook: {phaseLabel(status.data.webhook.phase)} · 최근 결과 {status.data.webhook.lastResult ? phaseLabel(status.data.webhook.lastResult) : "없음"}{status.data.webhook.consecutiveFailures > 0 ? ` · 연속 실패 ${status.data.webhook.consecutiveFailures}회` : ""}
        </Text>}
        {status.data?.assignments.map((row) => <View key={row.id} style={{ paddingVertical: 8 }}>
          <Text selectable style={text}>{row.id}</Text><Text style={text}>{phaseLabel(row.phase)} · 실패 {row.attempts}회</Text>
          <Text selectable style={{ color: theme.colors.foregroundMuted }}>Agent: {row.agentId ?? "없음"}</Text>
          {row.phase === "uncertain" && <Text style={{ color: theme.colors.statusWarning }}>생성 결과를 확인할 수 없어 자동 재시도를 중단했습니다. 호스트 담당자가 확인해야 합니다.</Text>}
        </View>)}
      </View>
    </SettingsCard></SettingsSection>
    {settings.status === "ready" ? <Editor key={settings.revision} values={settings.values} saving={settings.saving} error={settings.saveError} save={(values) => { void settings.save(values, settings.revision); }} /> : <Text style={text}>{settings.status === "loading" ? "설정을 불러오는 중…" : "설정을 불러오지 못했습니다."}</Text>}
  </ScrollView>;
}
