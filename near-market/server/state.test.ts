import { afterEach, it, expect } from "vitest";
import { mkdtemp, readFile, rm, stat, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "./state";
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
