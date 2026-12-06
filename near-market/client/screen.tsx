import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { openMarketWorkspace, queryProfiles, readDashboard, startRework, type JobStatus, type ProfileStatus } from "../shared/contracts";
import { phaseLabel } from "./status";

type Colors = PluginSurfaceProps["theme"]["colors"];
const filters = [
  ["all", "전체"], ["action", "조치 필요"], ["progress", "진행 중"], ["finished", "끝남"],
] as const;
type Filter = typeof filters[number][0];

const selections = new Map<string, { handle: string | undefined; filter: Filter }>();

const labels: Record<string, string> = {
  assigned: "배정", bid: "입찰", won: "낙찰", lost: "탈락", failed: "실패", started: "작업 시작",
  in_progress: "진행 중", submitted: "제출 · 검토 대기", rework: "수정 요청 처리 중", redo: "재작업 판정",
  disputed: "분쟁", dispute_resolved: "분쟁 판정", accepted: "완료 · 수락", cancelled: "취소",
  "hire.created": "배정", "hire.changes_requested": "수정 요청", "message.created": "Market 메시지",
  "hire.accepted": "수락", "hire.disputed": "분쟁", "hire.dispute_resolved": "분쟁 판정", "hire.refunded": "환불",
  open: "입찰 진행 중", pending: "입찰 결과 대기", rejected: "탈락",
};

function label(state: string) { return labels[state] ?? phaseLabel(state); }
function date(at: number | null | undefined) { return at == null ? "—" : new Date(at).toLocaleString("ko-KR"); }
function money(amount: JobStatus["amount"]) { return amount ? [amount.value, amount.token].filter(Boolean).join(" ") : "금액 미확인"; }

function Action({ title, onPress, colors, disabled = false, primary = false }: {
  title: string; onPress: () => void; colors: Colors; disabled?: boolean; primary?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={{ opacity: disabled ? 0.55 : 1, minHeight: 40, paddingHorizontal: 12, justifyContent: "center", borderRadius: 8,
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
  return <View style={{ flexGrow: 1, flexBasis: 280, minWidth: 0, borderWidth: 1, borderRadius: 12, borderColor: selected ? colors.accent : colors.border, backgroundColor: colors.surface1 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onSelect} style={{ padding: 16, gap: 10 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <Text style={{ fontSize: 18, fontWeight: "700", color: colors.foreground }}>@{profile.handle}</Text>
        <Text style={{ color, fontSize: 13, fontWeight: "600" }}>{badge}</Text>
      </View>
      <Metadata colors={colors}>{profile.category || "카테고리 미설정"}</Metadata>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 18 }}>
        {([["진행 중", progress], ["완료", completed], ["분쟁", disputes], ["열린 입찰", profile.openBids ?? "—"]] as const).map(([title, count]) =>
          <View key={title}>
            <Text style={{ color: colors.foreground, fontSize: 19, fontWeight: "700" }}>{count}</Text>
            <Metadata colors={colors}>{title}</Metadata>
          </View>)}
      </View>
      <View style={{ paddingTop: 8, borderTopWidth: 1, borderColor: colors.border }}>
        <Metadata colors={colors}>웹훅 · {label(profile.webhook?.phase ?? "starting")} · 마지막 수신 {date(profile.webhook?.lastDeliveryAt)}</Metadata>
        <Metadata colors={colors}>폴링 · 마지막 {date(profile.lastPollAt)}</Metadata>
        <Metadata colors={colors}>다음 {date(profile.nextPollAt)}</Metadata>
      </View>
    </Pressable>
    <View style={{ alignSelf: "flex-start", paddingHorizontal: 16, paddingBottom: 14 }}>
      <Action title={pending ? "조회 중…" : "지금 조회"} colors={colors} disabled={pending} onPress={onQuery} />
    </View>
  </View>;
}

function JobRow({ job, colors, compact, session, market, rework, restarting }: {
  job: JobStatus; colors: Colors; compact: boolean; session: (() => void) | undefined; market: (() => void) | undefined;
  rework: () => void; restarting: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const heading = { color: colors.foreground, fontWeight: "700" as const };
  return <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1, padding: 14, gap: 10 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)}
      style={{ flexDirection: compact ? "column" : "row", gap: 10 }}>
      <View style={{ flex: compact ? undefined : 1.5, minWidth: 0 }}>
        <Text style={heading}>{expanded ? "▾" : "▸"} {job.title}</Text>
        {job.amount && <Metadata colors={colors}>{money(job.amount)}</Metadata>}
        {job.round && <Metadata colors={colors}>{job.round}회차 · 수정 요청 {job.changes}/3{job.testRun ? " · Test run" : ""}</Metadata>}
      </View>
      <View style={{ flex: compact ? undefined : 1, minWidth: 0 }}>
        <Text style={heading}>입찰</Text>
        <Metadata colors={colors}>{job.bid ? `${date(job.bid.at)} · ${money(job.bid.amount)}` : "입찰 없음 (Test run/instant)"}</Metadata>
      </View>
      <View style={{ flex: compact ? undefined : 0.65, minWidth: 0 }}>
        <Text style={heading}>결과</Text>
        <Metadata colors={colors}>{job.result ? label(job.result) : "대기"}</Metadata>
      </View>
      <View style={{ flex: compact ? undefined : 1, minWidth: 0 }}>
        <Text style={heading}>현재 상태</Text>
        <Metadata colors={colors}>{label(job.state)}</Metadata>
        {job.autoAcceptAt !== null && job.state === "submitted" && <Metadata colors={colors}>자동 수락 {date(job.autoAcceptAt)}</Metadata>}
      </View>
    </Pressable>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Action title="세션 열기" colors={colors} disabled={!session} onPress={session ?? (() => {})} />
      {market && <Action title="market에서 보기" colors={colors} onPress={market} />}
      <Action title={restarting ? "재작업 확인 중…" : "재작업 시작"} colors={colors} disabled={!job.canRework || restarting} onPress={rework} />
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

export function MarketScreen({ theme, layout, navigation, host }: PluginSurfaceProps) {
  const { colors } = theme;
  const read = useRpc(readDashboard);
  const query = useRpc(queryProfiles);
  const rework = useRpc(startRework);
  const workspace = useRpc(openMarketWorkspace);
  const { data, isError, refetch } = useQuery({ queryKey: ["near-market", "dashboard", host.id], queryFn: () => read({}),
    refetchInterval: 5000, networkMode: "always", retry: false });
  const [handle, select] = useState(() => selections.get(host.id)?.handle);
  const [filter, setFilter] = useState<Filter>(() => selections.get(host.id)?.filter ?? "all");
  function selectProfile(value: string) {
    selections.set(host.id, { handle: value, filter });
    select(value);
  }
  function selectFilter(value: Filter) {
    selections.set(host.id, { handle, filter: value });
    setFilter(value);
  }
  const [querying, setQuerying] = useState<string | undefined>();
  const [restarting, setRestarting] = useState<string | undefined>();
  const [message, setMessage] = useState<string | null>(null);
  const profiles = data?.profiles ?? [];
  const selected = profiles.find((profile) => profile.handle === handle) ?? profiles[0];
  const jobs = selected?.jobs.filter((job) => filter === "all" || job.group === filter) ?? [];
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
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
      {profiles.map((profile) => <ProfileCard key={profile.handle} profile={profile} colors={colors} selected={selected?.handle === profile.handle}
        pending={profile.querying || querying === "" || querying === profile.handle} onSelect={() => selectProfile(profile.handle)} onQuery={() => { void refresh(profile.handle); }} />)}
    </View>
    {selected && <View key={selected.handle} style={{ gap: 12 }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 20, fontWeight: "700" }}>안건 · @{selected.handle}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {filters.map(([id, title]) => <Action key={id} title={title} colors={colors} primary={filter === id} onPress={() => selectFilter(id)} />)}
      </View>
      {jobs.length === 0 && <Metadata colors={colors}>표시할 안건이 없습니다.</Metadata>}
      {jobs.map((job) => {
        const agentId = job.agentId;
        const session = agentId && navigation ? () => navigation.openAgent({ agentId, serverId: host.id }) : undefined;
        return <JobRow key={job.id} job={job} colors={colors} compact={layout.compact} session={session}
          market={job.jobId && navigation?.openBrowser ? () => { void openMarket(selected, job); } : undefined}
          rework={() => { void retry(selected, job); }} restarting={restarting === job.id} />;
      })}
    </View>}
  </ScrollView>;
}
