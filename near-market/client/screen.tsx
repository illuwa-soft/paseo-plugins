import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import {
  assignmentsPagePath, configSchema, MARKET_API_BASE, preferences,
  WEBHOOK_HOST, WEBHOOK_PORT, WEBHOOK_PUBLIC_ORIGIN, webhookPath, type Config,
} from "../shared/contracts";
import { marketHealth, phaseLabel, useMarketStatus } from "./status";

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

type Theme = PluginSurfaceProps["theme"];

function ChannelCard({ title, indicator, theme, children }: {
  title: string;
  indicator: ReturnType<typeof marketHealth>["webhook"];
  theme: Theme;
  children: ReactNode;
}) {
  return (
    <SettingsCard>
      <View style={{ padding: 16, gap: 8 }}>
        <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontWeight: "600" }}>{title}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors[indicator.color] }} />
          <Text style={{ color: theme.colors.foreground }}>{indicator.label}</Text>
        </View>
        {children}
      </View>
    </SettingsCard>
  );
}

function Endpoint({ label, url, theme }: { label: string; url: string | null; theme: Theme }) {
  return <View style={{ gap: 2 }}>
    <Text style={{ color: theme.colors.foregroundMuted }}>{label}</Text>
    <Text selectable style={{ color: theme.colors.foreground }}>{url ?? "설정에서 handle 확인 필요"}</Text>
  </View>;
}

function displayTime(timestamp: number | null | undefined): string {
  if (timestamp === undefined) return "미확인";
  return timestamp === null ? "아직 없음" : new Date(timestamp).toLocaleString();
}

export function MarketScreen({ theme, layout, navigation }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  const { data, isError } = useMarketStatus();
  const health = marketHealth(data, isError);
  const webhook = data?.webhook;
  const path = settings.status === "ready" ? webhookPath(settings.values.handle) : null;
  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };

  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 20, gap: 16 }}>
    <SettingsSection title="NEAR Market 상태">
      <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 12 }}>
        <View style={layout.compact ? undefined : { flex: 1, minWidth: 0 }}>
          <ChannelCard title="웹훅" indicator={health.webhook} theme={theme}>
            <Endpoint label="공개 URL (터널 설정 필요)" url={path && WEBHOOK_PUBLIC_ORIGIN + path} theme={theme} />
            <Endpoint label="로컬 수신 URL" url={path && `http://${WEBHOOK_HOST}:${WEBHOOK_PORT}${path}`} theme={theme} />
            <Text style={muted}>최근 결과: {webhook ? (webhook.lastResult ? phaseLabel(webhook.lastResult) : "아직 없음") : "미확인"}</Text>
            <Text style={muted}>마지막 수신 성공: {displayTime(webhook?.lastDeliveryAt)}</Text>
            {webhook && webhook.consecutiveFailures > 0 && <Text style={{ color: theme.colors.statusWarning }}>연속 실패 {webhook.consecutiveFailures}회</Text>}
          </ChannelCard>
        </View>
        <View style={layout.compact ? undefined : { flex: 1, minWidth: 0 }}>
          <ChannelCard title="폴링" indicator={health.polling} theme={theme}>
            <Endpoint label="첫 페이지 URL" url={MARKET_API_BASE + assignmentsPagePath(0)} theme={theme} />
            <Text style={muted}>마지막 조회: {displayTime(data?.lastPollAt)}</Text>
            <Text style={muted}>다음 조회: {isError ? "미확인" : data?.phase === "disabled" ? "꺼짐" : displayTime(data?.nextPollAt)}</Text>
          </ChannelCard>
        </View>
      </View>
    </SettingsSection>
    {data && data.assignments.length > 0 && <SettingsSection title="배정 작업"><SettingsCard>
      <View style={{ padding: 16, gap: 16 }}>
        {data.assignments.map(({ id, phase, agentId, attempts }) => <View key={id} style={{ gap: 4 }}>
          <Text selectable style={text}>{id}</Text>
          <Text style={text}>{phaseLabel(phase)} · 실패 {attempts}회</Text>
          <Text selectable style={muted}>Agent: {agentId ?? "없음"}</Text>
          {agentId && navigation && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`배정 ${id}의 에이전트 상세 열기`}
              onPress={() => navigation.openAgent({ agentId })}
              style={{ alignSelf: "flex-start", justifyContent: "center", minHeight: 44 }}
            >
              <Text style={{ ...text, textDecorationLine: "underline" }}>에이전트 상세 열기</Text>
            </Pressable>
          )}
          {phase === "uncertain" && <Text style={{ color: theme.colors.statusWarning }}>생성 결과를 확인할 수 없어 자동 재시도를 중단했습니다. 호스트 담당자가 확인해야 합니다.</Text>}
        </View>)}
      </View>
    </SettingsCard></SettingsSection>}
    {settings.status === "ready" ? <Editor key={settings.revision} values={settings.values} saving={settings.saving} error={settings.saveError} save={(values) => { void settings.save(values, settings.revision); }} /> : <Text style={text}>{settings.status === "loading" ? "설정을 불러오는 중…" : "설정을 불러오지 못했습니다."}</Text>}
  </ScrollView>;
}
