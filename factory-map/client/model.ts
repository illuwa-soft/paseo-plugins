import { type EntryStatus, type PlanEntry, STATUSES } from "../shared/contracts";

export const SCREEN_ID = "factory-map";
/** The one display name: sidebar row and screen header. */
export const FACTORY_MAP_TITLE = "팩토리 지도";

export type OwnerGroup = { owner: string; entries: PlanEntry[] };
export type Section = { id: "problems" | "ok"; title: string; count: number; groups: OwnerGroup[] };

/** Problems first, in the order a reader should act on them. */
const STATUS_RANK: Record<EntryStatus, number> = { drift: 0, missing: 1, "not-link": 2, ok: 3 };

export function statusCounts(entries: readonly PlanEntry[]): { status: EntryStatus; count: number }[] {
  return STATUSES.map((status) => ({ status, count: entries.filter((entry) => entry.status === status).length }));
}

/**
 * Entries grouped by `owner`, owners in the order they first appear, rows by status rank. The sort
 * is stable, so the plan's own order breaks ties.
 */
export function groupByOwner(entries: readonly PlanEntry[]): OwnerGroup[] {
  const owners: string[] = [];
  entries.forEach((entry) => {
    if (!owners.includes(entry.owner)) owners.push(entry.owner);
  });
  return owners.map((owner) => ({
    owner,
    entries: entries
      .filter((entry) => entry.owner === owner)
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => STATUS_RANK[a.entry.status] - STATUS_RANK[b.entry.status] || a.index - b.index)
      .map(({ entry }) => entry),
  }));
}

/**
 * Every row that is not `ok` above every row that is, each half still grouped by owner, so a
 * problem in the last owner is never pushed below another owner's healthy rows. Empty halves are
 * left out.
 */
export function planSections(entries: readonly PlanEntry[]): Section[] {
  const problems = entries.filter((entry) => entry.status !== "ok");
  const healthy = entries.filter((entry) => entry.status === "ok");
  const sections: Section[] = [
    { id: "problems", title: "확인 필요", count: problems.length, groups: groupByOwner(problems) },
    { id: "ok", title: "정상", count: healthy.length, groups: groupByOwner(healthy) },
  ];
  return sections.filter((section) => section.count > 0);
}

/** `/Users/<name>/…` and `/home/<name>/…` as `~/…`; display only, the plan keeps absolute paths. */
export function shortPath(path: string | null): string {
  if (path === null) return "-";
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

export function shortHead(head: string): string {
  return /^[0-9a-f]{40}$/.test(head) ? head.slice(0, 7) : head;
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export const KIND_LABEL: Record<PlanEntry["kind"], string> = {
  link: "link",
  text: "text (내용 비교)",
  "release-link": "release-link",
};

export const FAILURE_LABEL = {
  spawn: "install_plan.py를 실행하지 못했습니다",
  exit: "install_plan.py가 실패했습니다",
  json: "install_plan.py 출력을 읽지 못했습니다",
  schema: "install-plan/v1 형식이 아닙니다",
} as const;
