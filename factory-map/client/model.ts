import { type EntryStatus, type PlanEntry, STATUSES } from "../shared/contracts";

export const SCREEN_ID = "factory-map";
/** The one display name: sidebar row and screen header. */
export const FACTORY_MAP_TITLE = "팩토리 지도";

export type OwnerGroup = { owner: string; entries: PlanEntry[]; problems: number };

/** Problems first, in the order a reader should act on them; `ok` last. */
const STATUS_RANK: Record<EntryStatus, number> = { drift: 0, missing: 1, "not-link": 2, ok: 3 };

export function statusCounts(entries: readonly PlanEntry[]): { status: EntryStatus; count: number }[] {
  return STATUSES.map((status) => ({ status, count: entries.filter((entry) => entry.status === status).length }));
}

/**
 * Entries grouped by `owner`. Inside a group, rows that are not `ok` come first; among groups,
 * those holding any such row come first. Both sorts are stable, so the plan's own order breaks ties.
 */
export function groupByOwner(entries: readonly PlanEntry[]): OwnerGroup[] {
  const owners: string[] = [];
  entries.forEach((entry) => {
    if (!owners.includes(entry.owner)) owners.push(entry.owner);
  });
  const groups = owners.map((owner) => {
    const rows = entries
      .filter((entry) => entry.owner === owner)
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => STATUS_RANK[a.entry.status] - STATUS_RANK[b.entry.status] || a.index - b.index)
      .map(({ entry }) => entry);
    return { owner, entries: rows, problems: rows.filter((entry) => entry.status !== "ok").length };
  });
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => Number(b.group.problems > 0) - Number(a.group.problems > 0) || a.index - b.index)
    .map(({ group }) => group);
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
