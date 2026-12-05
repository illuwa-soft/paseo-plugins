import { useState } from "react";
import { Text, View } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { configSchema, preferences, readStatus, type Config } from "../shared/contracts";

function Editor({ values, save, saving, error }: { values: Config; save: (value: Config) => void; saving: boolean; error: string | null }) {
  const [draft, setDraft] = useState(values);
  const parsed = configSchema.safeParse(draft);
  const fields = [
    ["handle", "Handle"], ["bitwardenFolder", "Bitwarden 폴더"], ["bitwardenItem", "Bitwarden 항목 이름"],
    ["provider", "Provider"], ["model", "모델 (빈 값은 기본값)"], ["mode", "Mode"],
  ] as const;
  return <SettingsSection title="설정">
    <SettingsCard>
      <SettingsSwitch label="Polling 사용" value={draft.enabled} onValueChange={(enabled) => setDraft({ ...draft, enabled })} />
      {fields.map(([key, label]) => <SettingsInput key={key} label={label} initialValue={draft[key]} onChangeText={(text) => setDraft((current) => ({ ...current, [key]: text }))} />)}
      <SettingsInput label="Polling 주기 (초, 30–3600)" initialValue={String(draft.pollSeconds)} onChangeText={(text) => setDraft((current) => ({ ...current, pollSeconds: Number(text) }))} />
      <SettingsAction label="비밀값은 호스트의 rbw에서만 읽습니다." hint="설정 화면을 한 번 연 뒤 호스트 연결이 준비됩니다. 잠금 해제는 호스트에서 rbw unlock을 실행하세요." actionLabel="저장" disabled={!parsed.success || saving} error={error ?? (!parsed.success ? "설정 값을 확인해 주세요." : null)} onPress={() => { if (parsed.success) save(parsed.data); }} />
    </SettingsCard>
  </SettingsSection>;
}

// Display labels for phase values written by server/poller.ts and server/assignment.ts.
const phaseLabels: Record<string, string> = {
  "waiting-for-host": "호스트 연결 대기",
  "invalid-settings": "설정 오류",
  disabled: "꺼짐",
  polling: "조회 중",
  "vault-locked": "Bitwarden 잠김",
  "model-unavailable": "모델 확인 불가",
  "poll-failed": "조회 실패",
  intent: "생성 준비",
  created: "생성됨",
  active: "작업 중",
  submitting: "제출 중",
  submitted: "제출 완료",
  uncertain: "확인 필요",
  blocked: "중단됨",
};

// Unknown phases fall back to the raw value so new server phases stay visible.
function phaseLabel(phase: string): string {
  return phaseLabels[phase] ?? phase;
}

export function MarketScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  const rpc = useRpc(readStatus);
  const status = useQuery({ queryKey: ["near-market", "status"], queryFn: () => rpc({}), refetchInterval: 5000 });
  const text = { color: theme.colors.foreground };
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 20, gap: 16 }}>
    <SettingsSection title="NEAR Market 상태"><SettingsCard>
      <View style={{ padding: 16, gap: 8 }}>
        <Text style={text}>{status.data ? phaseLabel(status.data.phase) : (status.isError ? "상태 조회 실패" : "연결 중")}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>마지막 조회: {status.data?.lastPollAt ? new Date(status.data.lastPollAt).toLocaleString() : "아직 없음"}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>다음 조회: {status.data?.phase === "disabled" ? "꺼짐" : status.data?.nextPollAt ? new Date(status.data.nextPollAt).toLocaleString() : "아직 없음"}</Text>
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
