import { mkdir, mkdtemp, readdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireLock } from "./lock";

const fresh = async () => join(await mkdtemp(join(tmpdir(), "sc-lock-")), "state", "run.lock");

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

  it("clears a run.sh lock older than the stale limit", async () => {
    const path = await fresh();
    await mkdir(path, { recursive: true });
    const old = new Date(Date.now() - 4 * 3_600_000);
    await utimes(path, old, old);
    const release = await acquireLock(path);
    expect(release).not.toBeNull();
    await release!();
  });
});
