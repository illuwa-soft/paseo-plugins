import {
  type SideResult,
  TRIGGER_FIELDS,
  type TriggerField,
  type TriggerFailureKind,
  type TriggerRow,
  type TriggerView,
} from "../shared/contracts";

export const FIELD_LABEL: Record<TriggerField, string> = {
  enabled: "enabled",
  on: "on",
  filters: "filters",
  agent: "agent",
  repos: "repos",
  headings: "프롬프트 개요",
};

export const SIDE_FAILURE_LABEL: Record<TriggerFailureKind, string> = {
  spawn: "명령을 실행하지 못했습니다",
  exit: "명령이 실패했습니다",
  json: "출력을 읽지 못했습니다",
  yaml: "YAML을 읽지 못했습니다",
  schema: "형식이 맞지 않습니다",
  files: "파일을 읽지 못했습니다",
};

export function formatEnabled(value: boolean | null | undefined): string {
  if (value === true) return "켜짐";
  if (value === false) return "꺼짐";
  return "-";
}

/** One field of one side as the screen prints it; a missing side is `-`. */
export function fieldText(view: TriggerView | null, field: TriggerField): string {
  if (view === null) return "-";
  const value = view[field];
  if (field === "enabled") return formatEnabled(view.enabled);
  if (Array.isArray(value)) return value.length === 0 ? "(없음)" : value.join(field === "on" || field === "repos" ? ", " : "\n");
  return String(value);
}

export function hasDrift(row: TriggerRow): boolean {
  return row.drift.length > 0 || row.only !== null;
}

/** What the row's badge says: which side is missing, how many fields differ, or that it agrees. */
export function driftLabel(row: TriggerRow, compared: boolean): string {
  if (!compared) return "비교 안 함";
  if (row.only === "repo") return "drift: 저장소에만 있음";
  if (row.only === "hub") return "drift: 운영에만 있음";
  if (row.drift.length > 0) return `drift: ${row.drift.map((field) => FIELD_LABEL[field]).join(", ")}`;
  return "일치";
}

/**
 * Drifting rows first, then the rest, both by name. Within each row, `enabled` is always shown and
 * every drifting field after it, in the contract's order.
 */
export function orderRows(rows: readonly TriggerRow[]): TriggerRow[] {
  const byName = (a: TriggerRow, b: TriggerRow) => a.name.localeCompare(b.name);
  return [...rows.filter(hasDrift).sort(byName), ...rows.filter((row) => !hasDrift(row)).sort(byName)];
}

/** `enabled` plus every drifting field; all fields when `expanded`. */
export function visibleFields(row: TriggerRow, expanded: boolean): TriggerField[] {
  if (expanded) return [...TRIGGER_FIELDS];
  return TRIGGER_FIELDS.filter((field) => field === "enabled" || row.drift.includes(field));
}

export type TriggerCounts = { total: number; drift: number; repoEnabled: number; hubEnabled: number; missingRefs: number };

export function triggerCounts(rows: readonly TriggerRow[]): TriggerCounts {
  return {
    total: rows.length,
    drift: rows.filter(hasDrift).length,
    repoEnabled: rows.filter((row) => row.repo?.enabled === true).length,
    hubEnabled: rows.filter((row) => row.hub?.enabled === true).length,
    missingRefs: rows.reduce((sum, row) => sum + row.refs.filter((ref) => !ref.exists).length, 0),
  };
}

export function sideLine(label: string, side: SideResult): string {
  return side.status === "ok" ? `${label}: ${side.source} · ${side.count}개` : `${label}: ${side.source} · ${SIDE_FAILURE_LABEL[side.kind]}`;
}
