import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HistoryEntry } from "../shared/contracts";
import { appendHistory, readHistory } from "./history";

const entry = (n: number): HistoryEntry => ({
  id: String(n),
  startedAt: new Date(n * 1000).toISOString(),
  finishedAt: new Date(n * 1000).toISOString(),
  trigger: "schedule",
  mode: "preview",
  outcome: "ok",
  error: null,
  counts: null,
  actions: [],
});

describe("history", () => {
  it("keeps the newest entries and returns them newest first", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "sc-hist-")), "history.jsonl");
    for (let n = 1; n <= 7; n += 1) await appendHistory(path, entry(n), 5);
    const list = await readHistory(path, 10);
    expect(list.map((item) => item.id)).toEqual(["7", "6", "5", "4", "3"]);
  });
});
