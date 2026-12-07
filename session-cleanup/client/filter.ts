import type { TreeRow } from "../shared/contracts";

export type Filter = "all" | "archive" | "keep";

export const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: "all", label: "전체" },
  { value: "archive", label: "보관" },
  { value: "keep", label: "유지" },
];

export function matches(row: Pick<TreeRow, "result">, filter: Filter): boolean {
  if (filter === "all") return true;
  return filter === "archive" ? row.result === "archive" : row.result !== "archive";
}

/**
 * Rows to draw for a filter, in tree order. A row that does not match is still drawn when a
 * descendant matches, so a filtered agent keeps its workspace as context (`context: true`).
 */
export function visibleRows(rows: readonly TreeRow[], filter: Filter): { row: TreeRow; context: boolean }[] {
  const shown = rows.map((row) => matches(row, filter));
  const context = rows.map(() => false);
  rows.forEach((row, index) => {
    if (!shown[index]) return;
    let parent = row.parent;
    let guard = 0;
    while (parent >= 0 && parent < rows.length && guard < rows.length) {
      if (!shown[parent]) context[parent] = true;
      parent = rows[parent]?.parent ?? -1;
      guard += 1;
    }
  });
  return rows.flatMap((row, index): { row: TreeRow; context: boolean }[] =>
    shown[index] ? [{ row, context: false }] : context[index] ? [{ row, context: true }] : [],
  );
}

export function rowMark(row: Pick<TreeRow, "result" | "pinned">): string {
  if (row.pinned) return "📌";
  if (row.result === "archive") return "🗑";
  if (row.result === "resume") return "🔄";
  return "✅";
}
