import type { BoardItem } from "../shared/board";
import type { OrgBoardResult } from "../shared/org-board";
import type { OrgBoardSettings } from "../shared/settings";

/** The catch-all column every board ends with. */
export const REST_COLUMN_NAME = "나머지 이슈";

export interface OrgBoardColumnView {
  name: string;
  count: number;
  items: BoardItem[];
}

export interface OrgBoardErrorView {
  org: string;
  message: string;
}

export interface OrgBoardView {
  /** The label columns in settings order, then the rest column. */
  columns: OrgBoardColumnView[];
  /** Organisations whose last answer was an error, in settings order. */
  errors: OrgBoardErrorView[];
}

export interface OrgBoardViewInput {
  settings: OrgBoardSettings;
  /** Each organisation's latest answer, keyed by normalised login. */
  results: ReadonlyMap<string, OrgBoardResult>;
  /** One organisation's login, or null for every registered organisation. */
  selectedOrg: string | null;
}

/** The one spelling labels are compared under; GitHub matches them case-insensitively too. */
export function labelKey(label: string): string {
  return label.trim().toLowerCase();
}

/**
 * What the organisation board draws, from the settings and the answers so
 * far. Each issue lands in exactly one column: the first of its own
 * organisation's `columnLabels` it carries, compared without case, or the
 * rest column when it carries none of them. Label columns keep the order they
 * were configured in and the spelling first entered; the rest column is last.
 * Every column lists its issues most recently updated first. Pure: no React,
 * no `gh`.
 */
export function deriveOrgBoardView({
  settings,
  results,
  selectedOrg,
}: OrgBoardViewInput): OrgBoardView {
  const visible = settings.orgs.filter(
    (org) => selectedOrg === null || org.login === selectedOrg,
  );
  const columns: OrgBoardColumnView[] = [];
  const columnByKey = new Map<string, OrgBoardColumnView>();
  visible.forEach((org) => {
    org.columnLabels.forEach((label) => {
      const key = labelKey(label);
      if (key === "" || columnByKey.has(key)) return;
      const column: OrgBoardColumnView = { name: label.trim(), count: 0, items: [] };
      columnByKey.set(key, column);
      columns.push(column);
    });
  });
  const rest: OrgBoardColumnView = { name: REST_COLUMN_NAME, count: 0, items: [] };

  const errors: OrgBoardErrorView[] = [];
  const seen = new Set<string>();
  visible.forEach((org) => {
    const result = results.get(org.login);
    if (result === undefined) return;
    if (result.status === "error") {
      errors.push({ org: org.login, message: result.error ?? "알 수 없는 오류" });
    }
    const priority = org.columnLabels.map(labelKey).filter((key) => key !== "");
    result.items.forEach((item) => {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      const carried = new Set(item.labels.map(labelKey));
      const match = priority.find((key) => carried.has(key));
      const column = match === undefined ? rest : columnByKey.get(match) ?? rest;
      column.items.push(item);
    });
  });

  columns.push(rest);
  columns.forEach((column) => {
    column.items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    column.count = column.items.length;
  });
  return { columns, errors };
}

export interface LabelSuggestion {
  /** The most common spelling among the organisation's issues. */
  label: string;
  /** Open issues carrying the label in any spelling. */
  count: number;
}

/**
 * Labels on an organisation's open issues that are not columns yet, for the
 * editor's suggestion chips. Spellings that differ only in case are one
 * suggestion, shown in the spelling most issues use; most used first, then by
 * name.
 */
export function suggestColumnLabels(
  items: readonly BoardItem[],
  columnLabels: readonly string[],
): LabelSuggestion[] {
  const taken = new Set(columnLabels.map(labelKey));
  const byKey = new Map<string, { count: number; spellings: Map<string, number> }>();
  items.forEach((item) => {
    new Set(item.labels).forEach((label) => {
      const key = labelKey(label);
      if (key === "" || taken.has(key)) return;
      const entry = byKey.get(key) ?? { count: 0, spellings: new Map<string, number>() };
      entry.count += 1;
      entry.spellings.set(label, (entry.spellings.get(label) ?? 0) + 1);
      byKey.set(key, entry);
    });
  });
  const suggestions = [...byKey.values()].map((entry) => {
    const [label] = [...entry.spellings.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )[0] ?? [""];
    return { label, count: entry.count };
  });
  return suggestions.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * `labels` with `input` appended, as typed but trimmed, or null when it is
 * blank or already a column in some other case.
 */
export function addColumnLabel(labels: readonly string[], input: string): string[] | null {
  const label = input.trim();
  if (label === "") return null;
  const key = labelKey(label);
  if (labels.some((existing) => labelKey(existing) === key)) return null;
  return [...labels, label];
}

/** `labels` with the entry at `index` moved one place up (-1) or down (+1); unchanged at an end. */
export function moveColumnLabel(
  labels: readonly string[],
  index: number,
  direction: -1 | 1,
): string[] {
  const target = index + direction;
  const next = [...labels];
  if (index < 0 || index >= next.length || target < 0 || target >= next.length) return next;
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(target, 0, moved);
  return next;
}

/** `labels` without the entry at `index`. */
export function removeColumnLabel(labels: readonly string[], index: number): string[] {
  return labels.filter((_, position) => position !== index);
}
