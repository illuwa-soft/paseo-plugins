/**
 * The organisation board's column label editor: per organisation, the labels
 * that become columns, in priority order. Suggestions come from the labels on
 * that organisation's open issues; anything else can be typed. A label that
 * differs from an existing one only in case is refused.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";

import type { OrgBoardResult } from "../shared/org-board";
import type { OrgBoardSettings } from "../shared/settings";
import {
  addColumnLabel,
  labelKey,
  moveColumnLabel,
  removeColumnLabel,
  REST_COLUMN_NAME,
  suggestColumnLabels,
} from "./org-board-model";

function useEditorStyles(theme: PluginTheme) {
  return useMemo(() => {
    const { colors } = theme;
    return {
      panel: {
        gap: 12,
        padding: 12,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
      },
      org: { gap: 6 },
      orgTitle: { color: colors.foreground, fontSize: 14, fontWeight: "600" as const },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingVertical: 2,
      },
      label: { flex: 1, color: colors.foreground, fontSize: 13 },
      fixed: { flex: 1, color: colors.foregroundMuted, fontSize: 13 },
      action: { color: colors.foreground, fontSize: 13, paddingHorizontal: 4 },
      disabled: { color: colors.foregroundMuted, fontSize: 13, paddingHorizontal: 4 },
      chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
      chip: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.border,
      },
      chipText: { color: colors.foreground, fontSize: 12 },
      input: {
        flex: 1,
        minWidth: 140,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        color: colors.foreground,
      },
      button: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: colors.surface2,
      },
      buttonText: { color: colors.foreground, fontSize: 13 },
      muted: { color: colors.foregroundMuted, fontSize: 12 },
      warning: { color: colors.statusWarning, fontSize: 12 },
      error: { color: colors.statusDanger, fontSize: 12 },
    };
  }, [theme]);
}

type EditorStyles = ReturnType<typeof useEditorStyles>;

interface OrgLabelsProps {
  login: string;
  labels: readonly string[];
  result: OrgBoardResult | undefined;
  theme: PluginTheme;
  styles: EditorStyles;
  onChange: (login: string, labels: string[]) => Promise<boolean>;
}

function OrgLabels({ login, labels, result, theme, styles, onChange }: OrgLabelsProps) {
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const suggestions = useMemo(
    () => suggestColumnLabels(result?.items ?? [], labels),
    [result, labels],
  );

  function add(input: string) {
    const next = addColumnLabel(labels, input);
    if (next === null) {
      if (input.trim() !== "") {
        setNotice(`'${input.trim()}'은(는) 이미 칸으로 쓰는 라벨입니다.`);
      }
      return;
    }
    setNotice(null);
    void onChange(login, next).then((saved) => {
      if (saved && labelKey(input) === labelKey(draft)) setDraft("");
    });
  }

  return (
    <View style={styles.org}>
      <Text style={styles.orgTitle}>{login}</Text>
      {labels.map((label, index) => (
        <View key={labelKey(label)} style={styles.row}>
          <Text style={styles.label}>{label}</Text>
          <Pressable
            disabled={index === 0}
            onPress={() => void onChange(login, moveColumnLabel(labels, index, -1))}
            accessibilityLabel={`${label} 위로`}
            hitSlop={6}
          >
            <Text style={index === 0 ? styles.disabled : styles.action}>↑</Text>
          </Pressable>
          <Pressable
            disabled={index === labels.length - 1}
            onPress={() => void onChange(login, moveColumnLabel(labels, index, 1))}
            accessibilityLabel={`${label} 아래로`}
            hitSlop={6}
          >
            <Text style={index === labels.length - 1 ? styles.disabled : styles.action}>↓</Text>
          </Pressable>
          <Pressable
            onPress={() => void onChange(login, removeColumnLabel(labels, index))}
            accessibilityLabel={`${label} 삭제`}
            hitSlop={6}
          >
            <Text style={styles.action}>✕</Text>
          </Pressable>
        </View>
      ))}
      <View style={styles.row}>
        <Text style={styles.fixed}>{REST_COLUMN_NAME} (항상 마지막)</Text>
      </View>
      {labels.length === 0 ? (
        <Text style={styles.warning}>칸 라벨이 없어 모든 이슈가 「{REST_COLUMN_NAME}」 칸에 나옵니다.</Text>
      ) : null}
      {suggestions.length > 0 ? (
        <View style={styles.chips}>
          {suggestions.map((suggestion) => (
            <Pressable
              key={labelKey(suggestion.label)}
              style={styles.chip}
              onPress={() => add(suggestion.label)}
              accessibilityLabel={`${suggestion.label} 칸 추가`}
            >
              <Text style={styles.chipText}>
                + {suggestion.label} · {suggestion.count}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : (
        <Text style={styles.muted}>
          {result === undefined ? "이슈를 받는 중이라 아직 제안할 라벨이 없습니다." : "제안할 라벨이 없습니다."}
        </Text>
      )}
      <View style={styles.row}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          onSubmitEditing={() => add(draft)}
          placeholder="라벨 직접 입력"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Pressable style={styles.button} onPress={() => add(draft)}>
          <Text style={styles.buttonText}>칸 추가</Text>
        </Pressable>
      </View>
      {notice === null ? null : <Text style={styles.error}>{notice}</Text>}
    </View>
  );
}

export interface OrgLabelEditorProps {
  settings: OrgBoardSettings;
  results: ReadonlyMap<string, OrgBoardResult>;
  theme: PluginTheme;
  onChange: (login: string, labels: string[]) => Promise<boolean>;
}

export function OrgLabelEditor({ settings, results, theme, onChange }: OrgLabelEditorProps) {
  const styles = useEditorStyles(theme);
  return (
    <View style={styles.panel}>
      <Text style={styles.muted}>
        토큰(gh 로그인)이 볼 수 있는 저장소의 이슈만 나옵니다. 이슈에 붙은 칸 라벨 가운데 위에 있는
        것이 먼저입니다.
      </Text>
      {settings.orgs.length === 0 ? (
        <Text style={styles.muted}>등록한 조직이 없습니다.</Text>
      ) : (
        settings.orgs.map((org) => (
          <OrgLabels
            key={org.login}
            login={org.login}
            labels={org.columnLabels}
            result={results.get(org.login)}
            theme={theme}
            styles={styles}
            onChange={onChange}
          />
        ))
      )}
    </View>
  );
}
