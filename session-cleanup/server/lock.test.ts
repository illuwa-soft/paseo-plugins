import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireLock, ORPHAN_LOCK_MS } from "./lock";

const fresh = async () => join(await mkdtemp(join(tmpdir(), "sc-lock-")), "state", "run.lock");
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

/** A pid that has exited, from a child that already ran to completion. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

async function foreignLock(path: string, owner: { pid: number; token: string } | null, age: Date) {
  await mkdir(path, { recursive: true });
  if (owner) await writeFile(join(path, "owner.json"), JSON.stringify({ ...owner, startedAt: age.toISOString() }));
  await utimes(path, age, age);
}

describe("acquireLock", () => {
  it("excludes a second holder and releases", async () => {
    const path = await fresh();
    const release = await acquireLock(path);
    expect(release).not.toBeNull();
    expect(await acquireLock(path)).toBeNull();
    await release!();
    const again = await acquireLock(path);
    expect(again).not.toBeNull();
    await again!();
  });

  it("respects a fresh run.sh lock (no owner file)", async () => {
    const path = await fresh();
    await mkdir(path, { recursive: true });
    expect(await acquireLock(path)).toBeNull();
    expect(await readdir(path)).toEqual([]);
  });

  it("keeps a run.sh lock older than 3 hours but within the orphan bound", async () => {
    const path = await fresh();
    await foreignLock(path, null, hoursAgo(4));
    expect(await acquireLock(path)).toBeNull();
  });

  it("clears a run.sh lock older than the orphan bound", async () => {
    const path = await fresh();
    await foreignLock(path, null, new Date(Date.now() - ORPHAN_LOCK_MS - 60_000));
    const release = await acquireLock(path);
    expect(release).not.toBeNull();
    await release!();
  });

  it("never steals a lock whose owner is alive, however old", async () => {
    const path = await fresh();
    await foreignLock(path, { pid: process.pid, token: "live" }, hoursAgo(72));
    expect(await acquireLock(path)).toBeNull();
    expect(JSON.parse(await readFile(join(path, "owner.json"), "utf8")).token).toBe("live");
  });

  it("reclaims a lock whose owner process is dead", async () => {
    const path = await fresh();
    await foreignLock(path, { pid: deadPid(), token: "dead" }, new Date());
    const release = await acquireLock(path);
    expect(release).not.toBeNull();
    expect(JSON.parse(await readFile(join(path, "owner.json"), "utf8")).token).not.toBe("dead");
    await release!();
    // No tombstones or guards are left next to the lock.
    expect(await readdir(dirname(path))).toEqual([]);
  });

  it("lets exactly one of two concurrent reclaimers win", async () => {
    const path = await fresh();
    await foreignLock(path, { pid: 999_999, token: "dead" }, new Date());
    const isAlive = (pid: number) => pid !== 999_999;
    const results = await Promise.all([acquireLock(path, { isAlive }), acquireLock(path, { isAlive })]);
    expect(results.filter((release) => release !== null)).toHaveLength(1);
    const owner = JSON.parse(await readFile(join(path, "owner.json"), "utf8"));
    expect(owner.pid).toBe(process.pid);
    await results.find((release) => release !== null)!();
    expect(await readdir(dirname(path))).toEqual([]);
  });

  it("release leaves a lock that is no longer ours", async () => {
    const path = await fresh();
    const release = await acquireLock(path);
    await writeFile(join(path, "owner.json"), JSON.stringify({ pid: process.pid, token: "other" }));
    await release!();
    expect(JSON.parse(await readFile(join(path, "owner.json"), "utf8")).token).toBe("other");
  });
});
