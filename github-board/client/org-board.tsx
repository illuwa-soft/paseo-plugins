/**
 * The organisation board: every open issue of the registered organisations.
 * This first cut has one column, the rest column, an inline editor that adds and
 * removes organisation logins, and a refresh; label columns, filters, the
 * status line and the client cache come in later releases.
 *
 * A card opens the personal board's detail panel and its Send to chat dialog,
 * the same components rather than copies, and nothing here changes GitHub.
 */
import {
  type PluginScreenProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Easing,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";

import { type BoardItem, sendOptions } from "../shared/board";
import { loadOrgBoard, normalizeOrgLogin, type OrgBoardResult } from "../shared/org-board";
import {
  displaySettings,
  type OrgBoardSettings,
  orgBoardSettings,
  promptSettings,
} from "../shared/settings";
import {
  DETAIL_CLOSE_MS,
  DETAIL_OPEN_MS,
  ItemDetailPanel,
  type LaunchResult,
  renderTemplate,
  SendDialog,
  templateFor,
  useStyles,
} from "./board";
import { deriveOrgBoardView, linkedPullRequestBadge } from "./org-board-model";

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
      cardSelected: { borderColor: colors.accent },
      cardTitle: { color: colors.foreground, fontSize: 14 },
      cardFooter: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      badge: {
        fontSize: 11,
        fontWeight: "600" as const,
        overflow: "hidden" as const,
        borderRadius: 8,
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderWidth: 1,
      },
      badgeOpen: { color: colors.statusSuccess, borderColor: colors.statusSuccess },
      badgeMerged: { color: colors.foregroundMuted, borderColor: colors.border },
      sendButton: {
        marginLeft: "auto" as const,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
      },
      sendText: { color: colors.foreground, fontSize: 12 },
      bodyFrame: { flex: 1 },
      empty: { color: colors.foregroundMuted, fontSize: 13, padding: pad },
    };
  }, [theme, layout.compact]);
}

type Styles = ReturnType<typeof useOrgStyles>;

function OrgCard({
  item,
  styles,
  selected,
  onOpen,
  onSend,
}: {
  item: BoardItem;
  styles: Styles;
  selected: boolean;
  onOpen: (item: BoardItem) => void;
  onSend: (item: BoardItem) => void;
}) {
  return (
    <Pressable
      style={[styles.card, selected ? styles.cardSelected : null]}
      onPress={() => onOpen(item)}
      accessibilityRole="button"
      accessibilityLabel={`${item.repository} #${item.number} 상세 보기`}
    >
      <Text style={styles.muted}>
        {item.repository} #{item.number}
        {item.author === null ? "" : ` · ${item.author}`}
      </Text>
      <Text style={styles.cardTitle}>{item.title}</Text>
      {item.labels.length > 0 ? <Text style={styles.muted}>{item.labels.join(" · ")}</Text> : null}
      <View style={styles.cardFooter}>
        {item.linkedPullRequests.map((pr) => {
          const badge = linkedPullRequestBadge(pr);
          return (
            <Text
              key={pr.url}
              style={[styles.badge, badge.tone === "open" ? styles.badgeOpen : styles.badgeMerged]}
            >
              {badge.text}
            </Text>
          );
        })}
        <Pressable
          style={styles.sendButton}
          onPress={() => onSend(item)}
          accessibilityRole="button"
          accessibilityLabel="Send to chat"
          hitSlop={4}
        >
          <Text style={styles.sendText}>Send to chat</Text>
        </Pressable>
      </View>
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
  const requested = useRef(new Set<string>());

  // The personal board's own styles, for the panel and the dialog it lends.
  const boardStyles = useStyles(props);
  const toast = useToast();
  const display = useSettings(displaySettings);
  const prompts = useSettings(promptSettings);
  const findProject = useRpc(sendOptions);
  /** Shared with the personal board: a width chosen on either opens both. */
  const savedFraction = display.status === "ready" ? display.values.detailWidthFraction : null;
  const promptValues = prompts.status === "ready" ? prompts.values : null;
  /** The card the launch dialog is open on, with its prompt already rendered. */
  const [sendTarget, setSendTarget] = useState<{ item: BoardItem; prompt: string } | null>(null);
  /** The card the detail panel is open on; kept while the panel slides out. */
  const [detailTarget, setDetailTarget] = useState<BoardItem | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const detailProgress = useRef(new Animated.Value(0)).current;
  /** The body's width, for clamping the panel's drag. Null until laid out. */
  const [bodyWidth, setBodyWidth] = useState<number | null>(null);

  // The personal board's open and close, timed the same: the panel and its
  // scrim run on one value, and only a finished close unmounts the panel.
  useEffect(() => {
    const animation = Animated.timing(detailProgress, {
      toValue: detailOpen ? 1 : 0,
      duration: detailOpen ? DETAIL_OPEN_MS : DETAIL_CLOSE_MS,
      easing: detailOpen ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
      useNativeDriver: false,
    });
    animation.start(({ finished }) => {
      if (finished && !detailOpen) setDetailTarget(null);
    });
    return () => animation.stop();
  }, [detailOpen, detailProgress]);

  const openDetails = useCallback((item: BoardItem) => {
    setDetailTarget(item);
    setDetailOpen(true);
  }, []);

  const closeDetails = useCallback(() => setDetailOpen(false), []);

  /**
   * Saved into the personal board's `display` document, once per drag. A
   * failure is logged, as the personal board does: the width is on screen.
   */
  const commitWidth = useCallback(
    (fraction: number) => {
      if (display.status !== "ready") return;
      void display
        .save({ ...display.values, detailWidthFraction: fraction }, display.revision)
        .then((saved) => {
          if (!saved) console.warn("[github-board] could not save the panel width");
        });
    },
    [display],
  );

  /**
   * The personal board's `issues` template, picked by the same rule. That
   * board knows each card's project from its own load; this one asks
   * `board.send-options`, which finds it by the same git remotes. A card with
   * no project opens on `byType.issues`, and the dialog then refuses it with
   * the personal board's own error.
   */
  const openSendDialog = useCallback(
    // Async function expression, not an async arrow — see the root AGENTS.md.
    async function openSendDialog(item: BoardItem) {
      let projectId: string | null = null;
      try {
        projectId = (await findProject({ repository: item.repository, url: item.url })).project.id;
      } catch {
        projectId = null;
      }
      const template =
        promptValues === null ? item.url : templateFor(promptValues, "issues", projectId);
      setSendTarget({ item, prompt: renderTemplate(template, item) });
    },
    [findProject, promptValues],
  );

  /** As the personal board lands a send: a toast, the card's tab, then the agent. */
  const handleLaunched = useCallback(
    (result: LaunchResult) => {
      const url = sendTarget?.item.url ?? null;
      setSendTarget(null);
      const where =
        result.hostLabel === null
          ? result.projectName
          : `${result.projectName} on ${result.hostLabel}`;
      toast.show(`Created “${result.workspaceName}” in ${where}. Opening it…`, {
        variant: "success",
      });
      if (url !== null) {
        props.navigation?.openBrowser?.({
          url,
          workspaceId: result.workspaceId,
          serverId: result.serverId,
        });
      }
      props.navigation?.openAgent({ agentId: result.agentId, serverId: result.serverId });
    },
    [props.navigation, sendTarget, toast],
  );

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

  /** The open card as the latest answer has it, or as pressed if it has left. */
  const detailItem = useMemo(() => {
    if (detailTarget === null) return null;
    const hit = view?.columns
      .flatMap((column) => column.items)
      .find((item) => item.id === detailTarget.id);
    return hit ?? detailTarget;
  }, [view, detailTarget]);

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
        <View
          style={styles.bodyFrame}
          onLayout={(event) => setBodyWidth(event.nativeEvent.layout.width)}
        >
          <ScrollView horizontal={false} style={styles.body}>
            {view.columns.map((column) => (
              <View key={column.name} style={styles.column}>
                <Text style={styles.columnTitle}>
                  {column.name} · {column.count}
                </Text>
                {column.items.map((item) => (
                  <OrgCard
                    key={item.id}
                    item={item}
                    styles={styles}
                    selected={detailItem?.id === item.id}
                    onOpen={openDetails}
                    onSend={(target) => void openSendDialog(target)}
                  />
                ))}
              </View>
            ))}
          </ScrollView>
          {detailItem !== null && !props.layout.compact ? (
            <Animated.View style={[boardStyles.detailScrim, { opacity: detailProgress }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close details"
                style={boardStyles.menuScrim}
                onPress={closeDetails}
              />
            </Animated.View>
          ) : null}
          {detailItem !== null ? (
            <ItemDetailPanel
              key={detailItem.id}
              item={detailItem}
              type="issues"
              styles={boardStyles}
              accentColor={props.theme.colors.accent}
              foregroundColor={props.theme.colors.foreground}
              bodyWidth={props.layout.compact ? null : bodyWidth}
              widthFraction={savedFraction}
              onWidthCommitted={commitWidth}
              progress={detailProgress}
              // Issues have no branch, so the panel never offers an update.
              updating={false}
              onClose={closeDetails}
              onSend={(target) => void openSendDialog(target)}
              onUpdateBranch={() => {}}
            />
          ) : null}
        </View>
      )}
      {sendTarget !== null ? (
        <SendDialog
          key={sendTarget.item.id}
          item={sendTarget.item}
          initialPrompt={sendTarget.prompt}
          hostId={props.host.id}
          hostLabel={props.host.label}
          styles={boardStyles}
          accentColor={props.theme.colors.accent}
          onCancel={() => setSendTarget(null)}
          onLaunched={handleLaunched}
        />
      ) : null}
    </View>
  );
}
