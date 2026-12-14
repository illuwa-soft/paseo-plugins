import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type HubStatus, PRESETS, type Preset, previewRpc, profilesRpc, sessionsRpc, statusRpc, switchRpc } from "../shared/contracts";
import { PRESET_SUMMARY, PRESET_TITLE, ROLE_LABEL, STATUS_KEY } from "./model";
import { makeStyles, type Styles } from "./styles";

type Theme = PluginScreenProps["theme"];

function Button({ label, onPress, disabled = false, primary = false, styles }: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  styles: Styles;
}) {
  return (
    <Pressable
      style={[primary ? styles.primary : styles.button, disabled ? styles.disabled : null]}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
    >
      <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
}

function ErrorText({ message, styles }: { message: string; styles: Styles }) {
  return <Text style={styles.danger}>{message}</Text>;
}

/** Shows what a switch would change; its confirm button is the only way to deploy. */
function ConfirmModal({ preset, theme, compact, onClose, onSwitched }: {
  preset: Preset;
  theme: Theme;
  compact: boolean;
  onClose: () => void;
  onSwitched: () => void;
}) {
  const styles = makeStyles(theme, compact);
  const toast = useToast();
  const loadPreview = useRpc(previewRpc);
  const callSwitch = useRpc(switchRpc);
  const preview = useQuery({
    queryKey: ["trigger-preset", "preview", preset],
    queryFn: () => loadPreview({ preset }),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const change = useMutation({
    mutationFn: (fingerprint: string) => callSwitch({ preset, fingerprint }),
    onSuccess: (result) => {
      if (result.status !== "ok") return;
      toast.show(`${preset} 프리셋으로 바꿨습니다. 트리거 ${result.changed}개.`, { variant: "success" });
      onSwitched();
    },
  });
  const plan = preview.data?.status === "ok" ? preview.data : null;
  const problem = change.error
    ? String(change.error)
    : change.data?.status === "error"
      ? change.data.message
      : preview.error
        ? String(preview.error)
        : preview.data?.status === "error"
          ? preview.data.message
          : null;

  return (
    <Modal title={`${preset} 프리셋으로 전환`} open onOpenChange={(open) => { if (!open && !change.isPending) onClose(); }}>
      <Modal.Content>
        {problem ? <ErrorText message={problem} styles={styles} /> : null}
        {preview.isFetching ? <Text style={styles.muted}>Hub를 읽고 dry-run으로 확인하는 중…</Text> : null}
        {plan && !preview.isFetching ? (
          <>
            <Text style={styles.text}>
              {plan.changes.length === 0 ? "이미 이 프리셋입니다." : `운영 트리거 ${plan.changes.length}개의 모델 설정이 바뀝니다.`}
            </Text>
            {plan.changes.map((item) => (
              <View key={item.name} style={styles.item}>
                <Text style={styles.mono}>{item.name}</Text>
                <Text style={styles.muted}>{`${item.before} → ${item.after}`}</Text>
              </View>
            ))}
            <Text style={styles.muted}>
              이미 실행 중인 세션은 그대로 끝까지 진행하고, 다음 트리거부터 새 모델로 시작합니다. 전환 전 상태는 ~/paseo-hub-backups에
              남깁니다.
            </Text>
          </>
        ) : null}
        <View style={styles.row}>
          <Button label="취소" onPress={onClose} disabled={change.isPending} styles={styles} />
          <Button
            primary
            label={change.isPending ? "전환하는 중…" : "전환"}
            disabled={plan === null || plan.changes.length === 0 || preview.isFetching || !change.isIdle}
            onPress={() => { if (plan) change.mutate(plan.fingerprint); }}
            styles={styles}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function TriggerList({ status, styles }: { status: HubStatus; styles: Styles }) {
  return (
    <View style={styles.card}>
      <Text style={styles.heading}>Hub에서 실행 중인 트리거</Text>
      {(["owner", "review"] as const).map((role) => (
        <View key={role} style={styles.group}>
          <Text style={styles.muted}>{ROLE_LABEL[role]}</Text>
          {status.triggers.filter((trigger) => trigger.role === role).map((trigger) => (
            <View key={trigger.name} style={styles.item}>
              <Text style={styles.mono}>{trigger.name}</Text>
              <Text style={styles.muted}>{trigger.agent}</Text>
            </View>
          ))}
        </View>
      ))}
      {status.unmanaged.length > 0 ? (
        <Text style={styles.muted}>{`프리셋이 바꾸지 않는 트리거: ${status.unmanaged.join(", ")}`}</Text>
      ) : null}
    </View>
  );
}

/** This daemon's saved agent profiles; shown for reference, never changed by a preset. */
function Profiles({ styles }: { styles: Styles }) {
  const load = useRpc(profilesRpc);
  const query = useQuery({ queryKey: ["trigger-preset", "profiles"], queryFn: () => load({}) });
  return (
    <View style={styles.card}>
      <Text style={styles.heading}>macmini에 저장된 에이전트 프로필</Text>
      <Text style={styles.muted}>프리셋을 바꿔도 이 프로필은 바뀌지 않습니다.</Text>
      {query.error ? <ErrorText message={String(query.error)} styles={styles} /> : null}
      {query.data?.status === "error" ? <ErrorText message={query.data.message} styles={styles} /> : null}
      {query.data?.status === "ok" && query.data.profiles.length === 0 ? <Text style={styles.muted}>저장된 프로필이 없습니다.</Text> : null}
      {query.data?.status === "ok"
        ? query.data.profiles.map((profile) => (
            <View key={profile.id} style={styles.item}>
              <Text style={styles.mono}>{profile.name}</Text>
              <Text style={styles.muted}>{profile.agent}</Text>
            </View>
          ))
        : null}
    </View>
  );
}

function OldSessions({ preset, styles }: { preset: Preset; styles: Styles }) {
  const load = useRpc(sessionsRpc);
  const query = useQuery({ queryKey: ["trigger-preset", "sessions", preset], queryFn: () => load({ preset }), enabled: false });
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.heading}>이전 모델로 살아 있는 세션</Text>
        <Button label={query.isFetching ? "찾는 중…" : "찾기"} disabled={query.isFetching} onPress={() => void query.refetch()} styles={styles} />
      </View>
      {query.error ? <ErrorText message={String(query.error)} styles={styles} /> : null}
      {query.data?.status === "error" ? <ErrorText message={query.data.message} styles={styles} /> : null}
      {query.data?.status === "ok" ? <Text style={styles.mono}>{query.data.text}</Text> : null}
    </View>
  );
}

export function PresetScreen({ theme, layout }: PluginScreenProps) {
  const styles = makeStyles(theme, layout.compact);
  const load = useRpc(statusRpc);
  const client = useQueryClient();
  const query = useQuery({ queryKey: STATUS_KEY, queryFn: () => load({}) });
  const [target, setTarget] = useState<Preset | null>(null);
  const status = query.data?.status === "ok" ? query.data : null;
  const active = PRESETS.find((preset) => status?.matches.includes(preset));
  const close = () => {
    setTarget(null);
    // A failed switch may have deployed some of its files, so the Hub is read again either way.
    void client.invalidateQueries({ queryKey: STATUS_KEY });
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.body}>
      <View style={styles.row}>
        <Text style={styles.title}>{PRESET_TITLE}</Text>
        <Button label={query.isFetching ? "읽는 중…" : "다시 읽기"} disabled={query.isFetching} onPress={() => void query.refetch()} styles={styles} />
      </View>
      <Text style={styles.muted}>팩토리가 새로 시작하는 세션의 모델을 정합니다. 전환하면 운영 Hub에 바로 반영됩니다.</Text>
      {query.error ? <ErrorText message={String(query.error)} styles={styles} /> : null}
      {query.data?.status === "error" ? <ErrorText message={query.data.message} styles={styles} /> : null}
      {status && active === undefined ? <Text style={styles.warning}>지금 Hub는 어느 프리셋과도 같지 않습니다.</Text> : null}
      <View style={styles.cards}>
        {PRESETS.map((preset) => (
          <View key={preset} style={[styles.card, styles.presetCard, preset === active ? styles.activeCard : null]}>
            <Text style={styles.heading}>{preset}</Text>
            <Text style={styles.text}>{PRESET_SUMMARY[preset]}</Text>
            {preset === active ? (
              <Text style={styles.success}>사용 중</Text>
            ) : (
              <Button primary label="이 프리셋으로" disabled={status === null} onPress={() => setTarget(preset)} styles={styles} />
            )}
          </View>
        ))}
      </View>
      {active !== undefined ? (
        <Text style={styles.warning}>
          illuwa-soft/paseo-hub 저장소에서 deploy하면 그 저장소의 트리거 값으로 바뀝니다.
        </Text>
      ) : null}
      {status ? <TriggerList status={status} styles={styles} /> : null}
      <Profiles styles={styles} />
      {active !== undefined ? <OldSessions preset={active} styles={styles} /> : null}
      {target ? (
        <ConfirmModal key={target} preset={target} theme={theme} compact={layout.compact} onClose={close} onSwitched={close} />
      ) : null}
    </ScrollView>
  );
}
