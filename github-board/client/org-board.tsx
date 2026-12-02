/**
 * The organisation board: every open issue of the registered organisations.
 * It has a column per configured label and the rest column, an inline editor
 * that adds and removes organisation logins, a column label editor behind the
 * gear, and a refresh; filters, the status line, the client cache and the
 * detail panel come in later releases.
 */
import {
  openExternalUrl,
  type PluginScreenProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import type { BoardItem } from "../shared/board";
import { loadOrgBoard, normalizeOrgLogin, type OrgBoardResult } from "../shared/org-board";
import { type OrgBoardSettings, orgBoardSettings } from "../shared/settings";
import { isOpenableLink } from "./link";
import { deriveOrgBoardView } from "./org-board-model";
import { OrgLabelEditor } from "./org-label-editor";

function useOrgStyles({ theme, layout }: PluginScreenProps) {
  return useMemo(() => {
    const { colors } = theme;
    const pad = layout.compact ? 12 : 20;
    return {
      screen: { flex: 1, backgroundColor: colors.surface0 },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        paddingHorizontal: pad,
        paddingVertical: layout.compact ? 10 : 14,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      },
      title: { color: colors.foreground, fontSize: layout.compact ? 17 : 20, fontWeight: "600" as const },
      spacer: { flex: 1 },
      input: {
        minWidth: 160,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        color: colors.foreground,
      },
      button: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: colors.surface2,
      },
      buttonText: { color: colors.foreground, fontSize: 13 },
      chip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.border,
      },
      chipText: { color: colors.foreground, fontSize: 13 },
      muted: { color: colors.foregroundMuted, fontSize: 12 },
      error: { color: colors.statusDanger, fontSize: 13, paddingHorizontal: pad, paddingTop: 8 },
      body: { flex: 1, padding: pad },
      columns: { gap: 10 },
      column: {
        flex: 1,
        minWidth: 260,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        padding: 10,
        gap: 8,
      },
      columnTitle: { color: colors.foreground, fontSize: 14, fontWeight: "600" as const },
      card: {
        padding: 10,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        gap: 4,
      },
      cardTitle: { color: colors.foreground, fontSize: 14 },
      empty: { color: colors.foregroundMuted, fontSize: 13, padding: pad },
    };
  }, [theme, layout.compact]);
}

type Styles = ReturnType<typeof useOrgStyles>;

function OrgCard({ item, styles }: { item: BoardItem; styles: Styles }) {
  const open = useCallback(
    function open() {
      if (isOpenableLink(item.url)) void openExternalUrl(item.url);
    },
    [item.url],
  );
  return (
    <Pressable style={styles.card} onPress={open} accessibilityRole="link">
      <Text style={styles.muted}>
        {item.repository} #{item.number}
        {item.author === null ? "" : ` · ${item.author}`}
      </Text>
      <Text style={styles.cardTitle}>{item.title}</Text>
      {item.labels.length > 0 ? <Text style={styles.muted}>{item.labels.join(" · ")}</Text> : null}
    </Pressable>
  );
}

export function OrgBoard(props: PluginScreenProps) {
  const styles = useOrgStyles(props);
  const settings = useSettings(orgBoardSettings);
  const load = useRpc(loadOrgBoard);
  const [results, setResults] = useState<ReadonlyMap<string, OrgBoardResult>>(new Map());
  const [loading, setLoading] = useState<ReadonlySet<string>>(new Set());
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const requested = useRef(new Set<string>());

  const values: OrgBoardSettings | null = settings.status === "ready" ? settings.values : null;
  const logins = useMemo(() => (values === null ? [] : values.orgs.map((org) => org.login)), [values]);

  const fetchOrg = useCallback(
    // Async function expression, not an async arrow — see the root AGENTS.md.
    async function fetchOrg(login: string, force: boolean) {
      setLoading((current) => new Set(current).add(login));
      try {
        const result = await load({ org: login, force });
        setResults((current) => new Map(current).set(login, result));
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setResults((current) =>
          new Map(current).set(login, {
            items: [],
            issueCount: 0,
            received: 0,
            status: "error",
            error: message,
            fetchedAt: Date.now(),
          }),
        );
      } finally {
        setLoading((current) => {
          const next = new Set(current);
          next.delete(login);
          return next;
        });
      }
    },
    [load],
  );

  // Each registered organisation is fetched once per mount, all at once; each
  // lands on the board as its own answer arrives.
  useEffect(() => {
    logins.forEach((login) => {
      if (requested.current.has(login)) return;
      requested.current.add(login);
      void fetchOrg(login, false);
    });
  }, [logins, fetchOrg]);

  const refresh = useCallback(
    function refresh() {
      logins.forEach((login) => {
        void fetchOrg(login, true);
      });
    },
    [logins, fetchOrg],
  );

  const save = useCallback(
    async function save(next: OrgBoardSettings): Promise<boolean> {
      if (settings.status !== "ready") return false;
      const saved = await settings.save(next, settings.revision);
      if (!saved) setNotice(settings.saveError ?? "설정을 저장하지 못했습니다.");
      return saved;
    },
    [settings],
  );

  const addOrg = useCallback(
    async function addOrg() {
      if (values === null) return;
      const login = normalizeOrgLogin(draft);
      if (login === "") return;
      if (values.orgs.some((org) => org.login === login)) {
        setNotice(`'${login}'은(는) 이미 등록된 조직입니다.`);
        return;
      }
      setNotice(null);
      if (await save({ ...values, orgs: [...values.orgs, { login, columnLabels: [] }] })) {
        setDraft("");
      }
    },
    [draft, values, save],
  );

  // The view is derived from the settings on every render, so a saved change
  // re-splits the columns at once, with no fetch.
  const setColumnLabels = useCallback(
    async function setColumnLabels(login: string, columnLabels: string[]): Promise<boolean> {
      if (values === null) return false;
      return save({
        ...values,
        orgs: values.orgs.map((org) => (org.login === login ? { ...org, columnLabels } : org)),
      });
    },
    [values, save],
  );

  const removeOrg = useCallback(
    async function removeOrg(login: string) {
      if (values === null) return;
      const prefix = `${login}/`;
      const saved = await save({
        orgs: values.orgs.filter((org) => org.login !== login),
        hiddenRepositories: values.hiddenRepositories.filter((repo) => !repo.startsWith(prefix)),
      });
      if (!saved) return;
      requested.current.delete(login);
      setResults((current) => {
        const next = new Map(current);
        next.delete(login);
        return next;
      });
    },
    [values, save],
  );

  const view = useMemo(
    () =>
      values === null ? null : deriveOrgBoardView({ settings: values, results, selectedOrg: null }),
    [values, results],
  );

  if (settings.status === "loading") {
    return (
      <View style={styles.screen}>
        <ActivityIndicator />
      </View>
    );
  }
  if (settings.status !== "ready" || view === null) {
    return (
      <View style={styles.screen}>
        <Text style={styles.error}>
          {"error" in settings ? settings.error : "설정을 읽지 못했습니다."}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        {props.layout.compact ? null : <Text style={styles.title}>조직 이슈</Text>}
        {logins.map((login) => (
          <View key={login} style={styles.chip}>
            <Text style={styles.chipText}>{login}</Text>
            <Pressable
              onPress={() => void removeOrg(login)}
              accessibilityLabel={`${login} 삭제`}
              hitSlop={6}
            >
              <Text style={styles.muted}>✕</Text>
            </Pressable>
          </View>
        ))}
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          onSubmitEditing={() => void addOrg()}
          placeholder="조직 login (예: illuwa-soft)"
          placeholderTextColor={props.theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Pressable style={styles.button} onPress={() => void addOrg()}>
          <Text style={styles.buttonText}>추가</Text>
        </Pressable>
        <View style={styles.spacer} />
        {loading.size > 0 ? <ActivityIndicator size="small" /> : null}
        <Pressable
          style={styles.button}
          onPress={() => setEditing((open) => !open)}
          accessibilityLabel="칸 라벨 설정"
        >
          <Text style={styles.buttonText}>⚙</Text>
        </Pressable>
        <Pressable style={styles.button} onPress={refresh} accessibilityLabel="새로고침">
          <Text style={styles.buttonText}>↻</Text>
        </Pressable>
      </View>
      {notice === null ? null : <Text style={styles.error}>{notice}</Text>}
      {view.errors.map((entry) => (
        <Text key={entry.org} style={styles.error}>
          {entry.org}: {entry.message}
        </Text>
      ))}
      {logins.length === 0 ? (
        <Text style={styles.empty}>조직을 추가하세요. 등록한 조직의 열린 이슈가 여기에 나옵니다.</Text>
      ) : (
        <ScrollView horizontal={false} style={styles.body} contentContainerStyle={styles.columns}>
          {editing && values !== null ? (
            <OrgLabelEditor
              settings={values}
              results={results}
              theme={props.theme}
              onChange={setColumnLabels}
            />
          ) : null}
          {view.columns.map((column, index) => (
            <View key={`${index}:${column.name}`} style={styles.column}>
              <Text style={styles.columnTitle}>
                {column.name} · {column.count}
              </Text>
              {column.items.map((item) => (
                <OrgCard key={item.id} item={item} styles={styles} />
              ))}
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  );
}
