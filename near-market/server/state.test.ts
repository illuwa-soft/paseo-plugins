import { afterEach, it, expect } from "vitest";
import { mkdtemp, readFile, rm, stat, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { utimes } from "node:fs/promises";
import { LOCK_STALE_MS, StateStore } from "./state";
import { readDeliverable } from "./assignment";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); roots.length = 0; });
async function root() { const path = await mkdtemp(join(tmpdir(), "near-market-test-")); roots.push(path); return path; }
it("keeps a single private JSON across replace, refuses a concurrent lock and account changes", async () => {
  const directory = await root();
  const store = new StateStore(directory);
  await store.locked(async () => {
    await expect(store.locked(async () => {})).rejects.toThrow();
    const state = await store.read("account");
    await store.write(state);
    state.rows.one = { phase: "uncertain", agentId: null, attempts: 0, nextAttemptAt: 0 };
    await store.write(state);
  });
  expect(JSON.parse(await readFile(join(directory, "state.json"), "utf8")).rows.one.phase).toBe("uncertain");
  expect((await stat(join(directory, "state.json"))).mode & 0o777).toBe(0o600);
  await expect(store.read("other-account")).rejects.toThrow("account_changed");
  await store.locked(async () => {});
});
it("rejects corrupt state instead of silently recreating assignments", async () => {
  const directory = await root();
  await writeFile(join(directory, "state.json"), "{");
  await expect(new StateStore(directory).read("account")).rejects.toThrow();
});
it("reads a finished deliverable and refuses symlinks and oversized files", async () => {
  const directory = await root();
  const deliverables = join(directory, "deliverables");
  await mkdir(deliverables);
  expect(await readDeliverable(directory, "missing")).toBeNull();
  await writeFile(join(deliverables, "done.md"), "# Done");
  expect(await readDeliverable(directory, "done")).toBe("# Done");
  await symlink(join(deliverables, "done.md"), join(deliverables, "link.md"));
  await expect(readDeliverable(directory, "link")).rejects.toThrow();
  await writeFile(join(deliverables, "big.md"), "x".repeat(256 * 1024 + 1));
  await expect(readDeliverable(directory, "big")).rejects.toThrow("deliverable_size");
});

it("reclaims a lock whose owner process is gone, or that a live process has held past the timeout", async () => {
  const directory = await root();
  const store = new StateStore(directory);
  const lock = join(directory, "state.lock");
  const ownerFile = join(lock, "owner.json");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  await mkdir(lock);
  await writeFile(ownerFile, JSON.stringify({ pid: dead, at: Date.now(), token: "crashed" }));
  await expect(store.locked(async () => "ran")).resolves.toBe("ran");

  // A live owner (this test runner's parent) within the timeout keeps its lock.
  await mkdir(lock);
  await writeFile(ownerFile, JSON.stringify({ pid: process.ppid, at: Date.now(), token: "live" }));
  await expect(store.locked(async () => "ran")).rejects.toThrow();
  // The pid may have been reused, so a lock older than the timeout is reclaimed anyway.
  await writeFile(ownerFile, JSON.stringify({ pid: process.ppid, at: Date.now() - LOCK_STALE_MS - 1, token: "old" }));
  await expect(store.locked(async () => "ran")).resolves.toBe("ran");

  // A crash between creating the lock and naming its owner falls back to the directory's age.
  await mkdir(lock);
  await expect(store.locked(async () => "ran")).rejects.toThrow();
  const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
  await utimes(lock, old, old);
  await expect(store.locked(async () => "ran")).resolves.toBe("ran");
});

it("reads legacy state without a migration and still refuses a different handle", async () => {
  const directory = await root();
  const store = new StateStore(directory);
  const previous = { version: 1, account: "account:old-folder:old-item", rows: { one: { phase: "active", agentId: "worker", attempts: 1, nextAttemptAt: 0 } }, deliveries: [{ id: "seen", event: "hire.created", assignmentId: "one", at: 1, pending: true }] };
  await writeFile(join(directory, "state.json"), JSON.stringify(previous));
  await expect(store.read("different")).rejects.toThrow("account_changed");
  await expect(store.read("account:old-folder")).rejects.toThrow("account_changed");
  expect(await store.read("account")).toEqual({ ...previous, account: "account" });
  expect(JSON.parse(await readFile(join(directory, "state.json"), "utf8"))).toEqual(previous);
  await store.write(await store.read("account"));
  expect(await store.read("account")).toEqual({ ...previous, account: "account" });
  await expect(store.read("different")).rejects.toThrow("account_changed");
});
