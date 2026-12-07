// Records every fs open so the tests can see which directories were fsynced.
const recorded = vi.hoisted(() => ({ opens: [] as Array<{ path: string; flags: string }> }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      recorded.opens.push({ path: String(args[0]), flags: String(args[1] ?? "r") });
      return fs.open(...args);
    },
  };
});
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceAtomically, writeOnce } from "./durable";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "near-market-durable-")); recorded.opens.length = 0; });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const staged = { prefix: ".tmp-" };
const directorySyncs = (directory: string) => recorded.opens.filter((open) => open.path === directory && open.flags === "r").length;
const stagedNames = (opens = recorded.opens) => opens.filter((open) => open.flags === "wx").map((open) => open.path);

describe("writeOnce", () => {
  it("creates the target from a staged file, syncs the directory and leaves no staged file", async () => {
    const target = join(root, "a.json");
    expect(await writeOnce(root, target, "first", { staged: { prefix: ".rev-", suffix: ".tmp" }, syncDirectory: "placed" })).toBe(true);
    expect(await readFile(target, "utf8")).toBe("first");
    expect(await readdir(root)).toEqual(["a.json"]);
    expect(stagedNames()).toEqual([expect.stringMatching(/\/\.rev-[0-9a-f-]{36}\.tmp$/)]);
    expect(directorySyncs(root)).toBe(1);
  });

  it("reports an existing target, keeps it and removes the staged file", async () => {
    const target = join(root, "a.json");
    await writeFile(target, "original");
    expect(await writeOnce(root, target, "second", { staged, syncDirectory: "placed" })).toBe(false);
    expect(await readFile(target, "utf8")).toBe("original");
    expect(await readdir(root)).toEqual(["a.json"]);
  });

  it("rethrows EEXIST as the link raised it when asked to", async () => {
    const target = join(root, "a.json");
    await writeFile(target, "original");
    await expect(writeOnce(root, target, "second", { staged, syncDirectory: "placed", onExisting: "throw" })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(target, "utf8")).toBe("original");
    expect(await readdir(root)).toEqual(["a.json"]);
  });

  it("syncs the directory for an existing target only with syncDirectory always", async () => {
    const target = join(root, "a.json");
    await writeFile(target, "original");
    await writeOnce(root, target, "x", { staged, syncDirectory: "placed" });
    expect(directorySyncs(root)).toBe(0);
    await writeOnce(root, target, "x", { staged, syncDirectory: "always" });
    expect(directorySyncs(root)).toBe(1);
  });

  it("leaves no target and no staged file when a failure comes between the staged write and the link", async () => {
    const target = join(root, "a.json");
    const failing = writeOnce(root, target, "x", { staged, syncDirectory: "placed", hooks: { async beforePlace() { throw new Error("injected"); } } });
    await expect(failing).rejects.toThrow("injected");
    expect(await readdir(root)).toEqual([]);
    expect(directorySyncs(root)).toBe(0);
  });

  it("throws a failing directory sync after the target is linked, and still removes the staged file", async () => {
    const target = join(root, "a.json");
    const failing = writeOnce(root, target, "x", { staged, syncDirectory: "placed", hooks: { async afterPlace() { throw new Error("injected dir sync"); } } });
    await expect(failing).rejects.toThrow("injected dir sync");
    expect(await readdir(root)).toEqual(["a.json"]);
  });

  it("creates the directory only when asked to", async () => {
    const directory = join(root, "nested", "dir");
    await expect(writeOnce(directory, join(directory, "a.json"), "x", { staged, syncDirectory: "placed" })).rejects.toMatchObject({ code: "ENOENT" });
    expect(await writeOnce(directory, join(directory, "a.json"), "x", { staged, createDirectory: true, syncDirectory: "placed" })).toBe(true);
    expect(await readdir(directory)).toEqual(["a.json"]);
  });
});

describe("replaceAtomically", () => {
  it("replaces the target with the new content and leaves no staged file", async () => {
    const target = join(root, "state.json");
    await writeFile(target, "old");
    await replaceAtomically(root, target, "new", { staged: { prefix: ".state-", suffix: ".tmp" }, syncDirectory: true });
    expect(await readFile(target, "utf8")).toBe("new");
    expect(await readdir(root)).toEqual(["state.json"]);
    expect(stagedNames()).toEqual([expect.stringMatching(/\/\.state-[0-9a-f-]{36}\.tmp$/)]);
  });

  it("keeps the previous target and removes the staged file when the rename fails", async () => {
    const target = join(root, "state.json");
    await mkdir(target);
    await writeFile(join(target, "inside"), "kept");
    await expect(replaceAtomically(root, target, "new", { staged, syncDirectory: true })).rejects.toThrow();
    expect(await readFile(join(target, "inside"), "utf8")).toBe("kept");
    expect(await readdir(root)).toEqual(["state.json"]);
  });

  it("keeps the previous target when a failure comes between the staged write and the rename", async () => {
    const target = join(root, "state.json");
    await writeFile(target, "old");
    const failing = replaceAtomically(root, target, "new", { staged, syncDirectory: true, hooks: { async beforePlace() { throw new Error("injected"); } } });
    await expect(failing).rejects.toThrow("injected");
    expect(await readFile(target, "utf8")).toBe("old");
    expect(await readdir(root)).toEqual(["state.json"]);
  });

  it("syncs the directory only when asked to", async () => {
    const target = join(root, "state.json");
    await replaceAtomically(root, target, "a", { staged, syncDirectory: false });
    expect(directorySyncs(root)).toBe(0);
    await replaceAtomically(root, target, "b", { staged, syncDirectory: true });
    expect(directorySyncs(root)).toBe(1);
  });

  it("runs afterPlace after the rename and before the directory sync", async () => {
    const target = join(root, "state.json");
    let seen: string | null = null;
    let syncsBefore = -1;
    await replaceAtomically(root, target, "new", {
      staged, syncDirectory: true,
      hooks: { async afterPlace() { seen = await readFile(target, "utf8"); syncsBefore = directorySyncs(root); } },
    });
    expect(seen).toBe("new");
    expect(syncsBefore).toBe(0);
    expect(directorySyncs(root)).toBe(1);
  });
});
