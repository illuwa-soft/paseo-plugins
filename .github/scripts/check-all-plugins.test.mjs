import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverPlugins, buildPlan, runPlan } from "./check-all-plugins.mjs";

function fixture(t, names) {
  const root = mkdtempSync(join(tmpdir(), "plugin-checks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of names) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "paseo-plugin.json"), "{}");
  }
  return root;
}

test("discovers new plugins and excludes hidden, dependency and non-plugin directories", (t) => {
  const root = fixture(t, ["old-plugin", "new-plugin", ".hidden", "node_modules"]);
  mkdirSync(join(root, "docs"));
  assert.deepEqual(discoverPlugins(root), ["new-plugin", "old-plugin"]);
});

test("every root check and npm gate includes every discovered plugin", (t) => {
  const root = fixture(t, ["old-plugin", "new-plugin"]);
  const plan = buildPlan(root, "origin/main");
  assert.deepEqual(plan[0].args, ["--test", ".github/scripts/check-all-plugins.test.mjs"]);
  assert.equal(plan.length, 11);
  for (const step of plan.slice(1, 5)) {
    assert.deepEqual(step.args.slice(-2), ["new-plugin", "old-plugin"]);
    assert.equal(step.cwd, root);
  }
  assert.deepEqual(plan[2].args.slice(0, 2), [".github/scripts/check-changelog-bump.mjs", "origin/main"]);
  for (const [index, plugin] of ["new-plugin", "old-plugin"].entries()) {
    const steps = plan.slice(5 + index * 3, 8 + index * 3);
    assert.deepEqual(steps.map((step) => step.args), [["ci"], ["run", "typecheck"], ["test"]]);
    assert.ok(steps.every((step) => step.command === "npm" && step.cwd === join(root, plugin)));
  }
});

test("empty discovery and missing or option-like base refs fail closed", (t) => {
  const root = fixture(t, []);
  assert.throws(() => discoverPlugins(root), /No plugin manifests/);
  for (const base of [undefined, "", "--help"]) assert.throws(() => buildPlan(root, base), /base ref/);
});

test("successful commands run in order without a shell", () => {
  const plan = [{ command: "first", args: ["arg"], cwd: "/tmp" }, { command: "second", args: [], cwd: "/tmp" }];
  const calls = [];
  runPlan(plan, (command, args, options) => { calls.push({ command, args, options }); return { status: 0 }; });
  assert.deepEqual(calls.map((call) => call.command), ["first", "second"]);
  assert.ok(calls.every((call) => call.options.shell === false));
});

test("nonzero exit, signal and spawn errors stop subsequent commands", () => {
  for (const result of [{ status: 2 }, { status: null, signal: "SIGTERM" }, { error: new Error("spawn failed") }]) {
    let calls = 0;
    assert.throws(() => runPlan([{ command: "first", args: [], cwd: "/tmp" }, { command: "never", args: [], cwd: "/tmp" }], () => { calls += 1; return result; }));
    assert.equal(calls, 1);
  }
});
