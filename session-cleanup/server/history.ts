import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type HistoryEntry, historyEntrySchema } from "../shared/contracts";

export const HISTORY_LIMIT = 200;

async function readAll(path: string): Promise<HistoryEntry[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [historyEntrySchema.parse(JSON.parse(line))];
      } catch {
        return [];
      }
    });
}

/** Appends one run and keeps the newest HISTORY_LIMIT lines. */
export async function appendHistory(path: string, entry: HistoryEntry, limit = HISTORY_LIMIT) {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(entry)}\n`);
  const entries = await readAll(path);
  if (entries.length > limit) {
    const tmp = `${path}.tmp`;
    await writeFile(tmp, entries.slice(-limit).map((item) => JSON.stringify(item)).join("\n") + "\n");
    await rename(tmp, path);
  }
}

/** Newest first. */
export async function readHistory(path: string, limit: number): Promise<HistoryEntry[]> {
  return (await readAll(path)).slice(-limit).reverse();
}
