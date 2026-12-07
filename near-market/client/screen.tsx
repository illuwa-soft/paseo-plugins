import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { openExternalUrl, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { MYSELF_BIDS_URL, openMarketWorkspace, queryProfiles, readDashboard, startRework, type JobStatus, type ProfileStatus } from "../shared/contracts";
import { BID_TEXT, bidFilterMatches, countsLine, emptyText, myselfArea, principalNote, readAlerts, rowPrincipal, scopeBadge, type BidFilter } from "./bid-scope";
import { phaseLabel } from "./status";
import { Recommendations } from "./recommendations";
import { AuditPanel } from "./audit";

type Colors = PluginSurfaceProps["theme"]["colors"];
const filters = [
  ["action", "조치 필요"], ["progress", "진행 중"], ["finished", "끝남"], ["all", "전체"],
] as const;
type Filter = typeof filters[number][0];

type ListSelection = { filter: Filter; page: number; bidFilter: BidFilter; bidPage: number };
const defaults: ListSelection = { filter: "all", page: 1, bidFilter: "progress", bidPage: 1 };
const selections = new Map<string, { handle: string | undefined; lists: Record<string, ListSelection> }>();
const bidFilters = [["progress", "진행 중"], ["lost", "낙찰 실패"], ["all", "전체"]] as const;
export function pageRows<T>(rows: T[], requested: number) {
  const pages = Math.max(1, Math.ceil(rows.length / 8));
  const page = Math.min(Math.max(1, requested), pages);
  return { rows: rows.slice((page - 1) * 8, page * 8), page, pages };
}

const labels: Record<string, string> = {
  assigned: "배정", bid: "입찰", won: "낙찰", lost: "탈락", failed: "실패", started: "작업 시작",
  in_progress: "진행 중", submitted: "제출 · 검토 대기", rework: "수정 요청 처리 중", redo: "재작업 판정",
  disputed: "분쟁", dispute_resolved: "분쟁 판정", accepted: "완료 · 수락", cancelled: "취소",
  "hire.created": "배정", "hire.changes_requested": "수정 요청", "message.created": "Market 메시지",
  "hire.accepted": "수락", "hire.disputed": "분쟁", "hire.dispute_resolved": "분쟁 판정", "hire.refunded": "환불",
  open: "입찰 진행 중", pending: "입찰 결과 대기", rejected: "탈락", withdrawn: "철회",
};

function label(state: string) { return labels[state] ?? phaseLabel(state); }
function date(at: number | null | undefined) { return at == null ? "—" : new Date(at).toLocaleString("ko-KR"); }
function money(amount: JobStatus["amount"]) { return amount ? [amount.value, amount.token].filter(Boolean).join(" ") : "금액 미확인"; }

function Action({ title, onPress, colors, disabled = false, primary = false }: {
  title: string; onPress: () => void; colors: Colors; disabled?: boolean; primary?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={{ opacity: disabled ? 0.55 : 1, minHeight: 32, paddingHorizontal: 12, justifyContent: "center", borderRadius: 8,
      borderWidth: 1, borderColor: primary ? colors.accent : colors.border, backgroundColor: primary ? colors.accent : colors.surface1 }}>
    <Text style={{ color: primary ? colors.accentForeground : colors.foreground, fontWeight: "600" }}>{title}</Text>
  </Pressable>;
}

function Metadata({ colors, children }: { colors: Colors; children: ReactNode }) {
  return <Text style={{ fontSize: 13, lineHeight: 20, color: colors.foregroundMuted }}>{children}</Text>;
}

function ProfileCard({ profile, selected, colors, onSelect, onQuery, pending }: {
  profile: ProfileStatus; selected: boolean; colors: Colors; onSelect: () => void; onQuery: () => void; pending: boolean;
}) {
  const connection = profile.connection;
  const badge = connection === "connected" ? "연결됨" : connection === "vault-locked" ? "토큰 잠김" : connection === "poll-failed" ? "조회 실패" : "연결 미확인";
  const color = connection === "connected" ? colors.statusSuccess : connection === "poll-failed" ? colors.statusDanger : colors.statusWarning;
  const progress = profile.jobs.filter((job) => job.group === "progress").length;
  const completed = profile.jobs.filter((job) => job.state === "accepted").length;
  const disputes = profile.jobs.filter((job) => job.state === "disputed").length;
  const clock = (at: number | null) => at === null ? "—" : new Date(at).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 8, borderWidth: 1, borderRadius: 8,
    borderColor: selected ? colors.accent : colors.border, backgroundColor: colors.surface1 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onSelect} style={{ flex: 1, minWidth: 0 }}>
      <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>@{profile.handle} · <Text style={{ color }}>{badge}</Text> · 진행 {progress} · 완료 {completed} · 분쟁 {disputes} · 열린 입찰 {profile.openBids ?? "—"} · 폴링 {clock(profile.lastPollAt)} / 다음 {clock(profile.nextPollAt)}</Text>
    </Pressable>
    <Action title={pending ? "조회 중…" : "지금 조회"} colors={colors} disabled={pending} onPress={onQuery} />
  </View>;
}

function RowAction({ title, icon, colors, onPress, disabled = false }: {
  title: string; icon: "MessageSquare" | "ExternalLink" | "RotateCcw"; colors: Colors; onPress: () => void; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.45 : 1 }}>
    <Icon name={icon} size={16} color={colors.foreground} />
  </Pressable>;
}

function JobRow({ job, colors, compact, session, market, rework, restarting, principal }: {
  job: JobStatus; colors: Colors; compact: boolean; session: (() => void) | undefined; market: (() => void) | undefined;
  rework: () => void; restarting: boolean; principal?: string | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const heading = { color: colors.foreground, fontWeight: "700" as const };
  return <View style={{ borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, paddingHorizontal: 8, paddingVertical: 6 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)} style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ ...heading, flexShrink: 1, lineHeight: 20 }}>{expanded ? "▾" : "▸"} {job.title}</Text>
          <Text style={{ color: job.group === "action" ? colors.statusWarning : colors.foregroundMuted, backgroundColor: colors.surface0, borderRadius: 4, paddingHorizontal: 4, fontSize: 11 }}>{!job.assignmentId && job.state === "accepted" ? "낙찰" : label(job.state)}</Text>
        </View>
        <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 20, color: colors.foregroundMuted }}>
          {job.assignmentId ? `${job.round ?? "—"}회차 · 수정 요청 ${job.changes}/3 · 자동 수락 ${date(job.autoAcceptAt)}` : [principal, money(job.bid?.amount ?? null), date(job.bid?.at)].filter(Boolean).join(" · ")}
        </Text>
      </Pressable>
      <View style={{ flexDirection: "row" }}>
        {job.assignmentId && <RowAction title="세션 열기" icon="MessageSquare" colors={colors} disabled={!session} onPress={session ?? (() => {})} />}
        {market && <RowAction title="market에서 보기" icon="ExternalLink" colors={colors} onPress={market} />}
        {job.canRework && <RowAction title={restarting ? "재작업 확인 중…" : "재작업 시작"} icon="RotateCcw" colors={colors} disabled={restarting} onPress={rework} />}
      </View>
    </View>
    {expanded && <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 10, gap: 6 }}>
      <Text accessibilityRole="header" style={heading}>진행 이력</Text>
      {job.history.length === 0 && <Metadata colors={colors}>기록된 이력이 없습니다.</Metadata>}
      {job.history.map(({ at, event, round }) =>
        <View key={`${event}:${at}`} style={{ paddingLeft: 12, borderLeftWidth: 2, borderColor: colors.accent }}>
          <Text style={{ color: colors.foreground }}>{round ? `${round}회차 ` : ""}{label(event)}</Text>
          <Metadata colors={colors}>{date(at)}</Metadata>
        </View>)}
    </View>}
  </View>;
}

/** The bid tab's scope header: whose bids, what is left out, and how fresh the list is. */
function bidScopeHeader(profile: ProfileStatus, colors: Colors, openMyself: () => void) {
  const badge = scopeBadge(profile.bidScope);
  const note = principalNote(profile.bidScope);
  return <View style={{ gap: 6 }}>
    <Text accessibilityRole="header" style={{ color: colors[badge.tone], fontSize: 18, fontWeight: "700" }}>{badge.text}</Text>
    {note && <Text style={{ color: colors[note.tone], fontSize: 13, lineHeight: 20 }}>{note.text}</Text>}
    <Metadata colors={colors}>{BID_TEXT.notice}</Metadata>
    {readAlerts(profile.bidScope).map((line) =>
      <Text key={line.text} accessibilityRole="alert" style={{ color: colors[line.tone], fontSize: 13, lineHeight: 20 }}>{line.text}</Text>)}
    <Metadata colors={colors}>{countsLine(profile)}</Metadata>
    <View style={{ gap: 4, padding: 8, borderWidth: 1, borderRadius: 8, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{myselfArea.title} · {myselfArea.count}</Text>
      <Metadata colors={colors}>{myselfArea.text}</Metadata>
      <View style={{ flexDirection: "row" }}>
        <Action title={BID_TEXT.myselfLink} colors={colors} onPress={openMyself} />
      </View>
    </View>
  </View>;
}

export function MarketScreen({ theme, layout, navigation, host }: PluginSurfaceProps) {
  const { colors } = theme;
  const read = useRpc(readDashboard);
  const query = useRpc(queryProfiles);
  const rework = useRpc(startRework);
  const workspace = useRpc(openMarketWorkspace);
  const { data, isError, refetch } = useQuery({ queryKey: ["near-market", "dashboard", host.id], queryFn: () => read({}),
    refetchInterval: 5000, networkMode: "always", retry: false });
  const [handle, select] = useState(() => selections.get(host.id)?.handle);
  const [lists, setLists] = useState<Record<string, ListSelection>>(() => selections.get(host.id)?.lists ?? {});
  function selectProfile(value: string) {
    selections.set(host.id, { handle: value, lists });
    select(value);
  }
  const [querying, setQuerying] = useState<string | undefined>();
  const [restarting, setRestarting] = useState<string | undefined>();
  const [message, setMessage] = useState<string | null>(null);
  const profiles = data?.profiles ?? [];
  const selected = profiles.find((profile) => profile.handle === handle) ?? profiles[0];
  const selection = (selected && lists[selected.handle]) ?? defaults;
  const { filter, bidFilter } = selection;
  function updateSelection(patch: Partial<ListSelection>) {
    if (!selected) return;
    const next = { ...lists, [selected.handle]: { ...selection, ...patch } };
    selections.set(host.id, { handle: selected.handle, lists: next });
    setLists(next);
  }
  const jobs = pageRows(selected?.jobs.filter((job) => filter === "all" || job.group === filter) ?? [], selection.page);
  const filteredBids = selected?.bids.filter((bid) => bidFilterMatches(bidFilter, bid)) ?? [];
  const bids = pageRows(filteredBids, selection.bidPage);
  const bidEmpty = selected ? emptyText(selected.bidScope, selected.bids.length, filteredBids.length) : null;
  const inProgress = querying !== undefined || profiles.some((profile) => profile.querying);

  async function refresh(target?: string) {
    if (querying !== undefined) return;
    setQuerying(target ?? "");
    setMessage(null);
    try { await query(target === undefined ? {} : { handle: target }); await refetch(); }
    catch { setMessage("조회 요청을 보내지 못했습니다."); }
    finally { setQuerying(undefined); }
  }
  async function retry(profile: ProfileStatus, job: JobStatus) {
    if (!job.assignmentId || restarting) return;
    setRestarting(job.id);
    setMessage(null);
    try {
      const result = await rework({ handle: profile.handle, assignmentId: job.assignmentId });
      if (!result.started) setMessage("회차를 다시 열 수 없습니다. 현재 상태와 세션을 확인해 주세요.");
      await refetch();
    } catch { setMessage("재작업 요청을 처리하지 못했습니다."); }
    finally { setRestarting(undefined); }
  }
  function openMyself() {
    setMessage(null);
    openExternalUrl(MYSELF_BIDS_URL).catch(() => setMessage("웹 브라우저를 열지 못했습니다."));
  }
  async function openMarket(profile: ProfileStatus, job: JobStatus) {
    const browser = navigation?.openBrowser;
    if (!browser || !job.jobId) return;
    setMessage(null);
    try {
      const workspaceId = job.workspaceId ?? profile.workspaceId ?? (await workspace({ handle: profile.handle })).workspaceId;
      if (!workspaceId) { setMessage("Market을 열 작업공간을 찾지 못했습니다."); return; }
      browser({ workspaceId, serverId: host.id, url: `https://market.near.ai/hiring/jobs/${encodeURIComponent(job.jobId)}` });
    } catch { setMessage("Paseo 브라우저를 열지 못했습니다."); }
  }

  return <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 22, gap: 18 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "700", fontSize: 23 }}>에이전트 프로필</Text>
      <Action title="모든 프로필 지금 조회" colors={colors} primary disabled={profiles.length === 0 || inProgress} onPress={() => { void refresh(); }} />
    </View>
    {message && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{message}</Text>}
    {isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>NEAR Market 상태를 불러오지 못했습니다.</Text>}
    {!isError && profiles.length === 0 && <Metadata colors={colors}>{data ? "설정에서 에이전트 프로필을 연결해 주세요." : "프로필을 불러오는 중…"}</Metadata>}
    <View style={{ gap: 8 }}>
      {profiles.map((profile) => <ProfileCard key={profile.handle} profile={profile} colors={colors} selected={selected?.handle === profile.handle}
        pending={profile.querying || querying === "" || querying === profile.handle} onSelect={() => selectProfile(profile.handle)} onQuery={() => { void refresh(profile.handle); }} />)}
    </View>
    {selected && <View key={selected.handle} style={{ flexDirection: layout.compact ? "column" : "row", flexWrap: layout.compact ? "nowrap" : "wrap", gap: 16 }}>
      {([{ title: "입찰", kind: "bids", data: bids, tabs: bidFilters, current: bidFilter },
        { title: "수주", kind: "jobs", data: jobs, tabs: filters, current: filter }] as const).map((list) =>
        <View key={list.kind} style={{ flexGrow: 1, flexBasis: layout.compact ? "auto" : 420, width: layout.compact ? "100%" : undefined, minWidth: 0, gap: 8 }}>
          {list.kind === "bids" ? bidScopeHeader(selected, colors, openMyself)
            : <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>{list.title} · @{selected.handle}</Text>}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
            {list.tabs.map(([id, title]) => <Action key={id} title={title} colors={colors} primary={list.current === id}
              onPress={() => list.kind === "bids" ? updateSelection({ bidFilter: id as BidFilter, bidPage: 1 }) : updateSelection({ filter: id as Filter, page: 1 })} />)}
          </View>
          {list.kind === "bids" ? bidEmpty && <Metadata colors={colors}>{bidEmpty}</Metadata>
            : list.data.rows.length === 0 && <Metadata colors={colors}>표시할 수주가 없습니다.</Metadata>}
          {list.data.rows.map((job) => {
            const agentId = job.agentId;
            const session = agentId && navigation ? () => navigation.openAgent({ agentId, serverId: host.id }) : undefined;
            return <JobRow key={job.id} job={job} colors={colors} compact={layout.compact} session={session}
              market={job.jobId && navigation?.openBrowser ? () => { void openMarket(selected, job); } : undefined}
              rework={() => { void retry(selected, job); }} restarting={restarting === job.id}
              principal={list.kind === "bids" ? rowPrincipal(job.principal, selected.bidScope) : undefined} />;
          })}
          {list.data.rows.length > 0 && <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Action title="이전" colors={colors} disabled={list.data.page === 1} onPress={() => updateSelection(list.kind === "bids" ? { bidPage: list.data.page - 1 } : { page: list.data.page - 1 })} />
            <Metadata colors={colors}>{list.data.page} / {list.data.pages}</Metadata>
            <Action title="다음" colors={colors} disabled={list.data.page === list.data.pages} onPress={() => updateSelection(list.kind === "bids" ? { bidPage: list.data.page + 1 } : { page: list.data.page + 1 })} />
          </View>}
          {list.kind === "bids" && <Metadata colors={colors}>{BID_TEXT.guidance}</Metadata>}
        </View>)}
    </View>}
    {selected && <Recommendations key={`recommendations:${selected.handle}`} handle={selected.handle} hostId={host.id} colors={colors}
      openAgent={navigation ? (agentId) => navigation.openAgent({ agentId, serverId: host.id }) : undefined} />}
    {selected && <AuditPanel key={`audit:${selected.handle}`} handle={selected.handle} colors={colors} />}
  </ScrollView>;
}
