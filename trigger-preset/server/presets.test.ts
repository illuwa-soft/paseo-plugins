import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { PRESETS } from "../shared/contracts";
import { describeError, type Run } from "./command";
import { createPresets, installedDirectory } from "./presets";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exec = promisify(execFile);

const OWNERS = ["implement", "paseo-hub-issue-owner", "taskmarket-decision"];

let base: string;
let hub: string;
let backupRoot: string;
let deploys: string[][];
let deploy: (project: string) => Promise<void>;

/** The real CLI against a Hub that is a directory of YAML files. */
const run: Run = async (command, args, cwd) => {
  if (command === "python3") return (await exec(command, args)).stdout;
  if (args[1] === "export") {
    await cp(hub, args[2] ?? "", { recursive: true });
    return "{}";
  }
  deploys.push(args);
  if (!args.includes("--dry-run")) await deploy(cwd ?? "");
  return "[]";
};

const presets = () => createPresets({ run, pluginDirectory: async () => ROOT, backupRoot });

function trigger(name: string): string {
  const model = OWNERS.includes(name) ? "claude-sonnet-5-5" : "claude-opus-5-5";
  return `name: ${name}\nenabled: true\nrun:\n  agent:\n    provider: claude\n    model: ${model}\n    mode: bypassPermissions\n  prompt: |\n    hi\n`;
}

async function previewed(preset: (typeof PRESETS)[number]): Promise<string> {
  const result = await presets().preview(preset);
  if (result.status !== "ok") throw new Error(result.message);
  return result.fingerprint;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "trigger-preset-test-"));
  hub = join(base, "hub");
  backupRoot = join(base, "backups");
  deploys = [];
  deploy = (project) => cp(join(project, ".paseo/triggers"), hub, { recursive: true });
  await mkdir(hub);
  const roles = /^roles:\n([\s\S]*?)^presets:/m.exec(await readFile(join(ROOT, "trigger-presets.yml"), "utf8"))?.[1] ?? "";
  const names = [...roles.matchAll(/\[([^\]]*)\]/g)].flatMap((list) => (list[1] ?? "").split(",").map((name) => name.trim()));
  await Promise.all([...names, "smoke-hub"].map((name) => writeFile(join(hub, `${name}.yml`), trigger(name))));
});
afterEach(() => rm(base, { recursive: true, force: true }));

test("the presets the screen offers are the ones the CLI knows", async () => {
  const text = await readFile(join(ROOT, "trigger-presets.yml"), "utf8");
  expect([...(text.split("\npresets:\n")[1] ?? "").matchAll(/^ {2}(\w+):$/gm)].map((match) => match[1])).toEqual([...PRESETS]);
});

test("status reports the matching preset and what it leaves alone", async () => {
  const result = await presets().status();
  expect(result).toMatchObject({ status: "ok", matches: ["claude"], unmanaged: ["smoke-hub"] });
  expect(result.status === "ok" && result.triggers).toHaveLength(12);
});

test("a disabled trigger is neither listed nor switched", async () => {
  const disabled = trigger("taskmarket-decision").replace("enabled: true", "enabled: false");
  await writeFile(join(hub, "taskmarket-decision.yml"), disabled);
  await writeFile(join(hub, "smoke-hub.yml"), trigger("smoke-hub").replace("enabled: true", "enabled: false"));
  const status = await presets().status();
  expect(status).toMatchObject({ status: "ok", matches: ["claude"], unmanaged: [] });
  expect(status.status === "ok" && status.triggers.map((t) => t.name)).not.toContain("taskmarket-decision");
  // normal은 담당 역할과 리뷰 역할을 모두 바꾸므로 꺼진 taskmarket-decision만 빠진다.
  expect(await presets().switchTo("normal", await previewed("normal"))).toMatchObject({ status: "ok", changed: 11 });
  expect(await readFile(join(hub, "taskmarket-decision.yml"), "utf8")).toBe(disabled);
});

test("a preview lists every change and deploys nothing", async () => {
  const result = await presets().preview("normal");
  const changes = result.status === "ok" ? result.changes : [];
  expect(changes.map((change) => change.name)).toHaveLength(12);
  expect(changes.find((change) => change.name === "implement")).toMatchObject({ before: "claude · claude-sonnet-5-5 · bypassPermissions", after: "glm-hub · haiku · medium · bypassPermissions" });
  expect(changes.find((change) => change.name === "code-review")).toMatchObject({ before: "claude · claude-opus-5-5 · bypassPermissions", after: "glm-hub · opus · bypassPermissions" });
  expect(deploys.every((args) => args.includes("--dry-run"))).toBe(true);
  expect(await previewed("claude")).not.toBe("");
});

test("a trigger that differs only in permission mode is shown and switched", async () => {
  await writeFile(join(hub, "code-review.yml"), trigger("code-review").replace("bypassPermissions", "auto"));
  expect(await presets().preview("claude")).toMatchObject({
    status: "ok",
    changes: [{ name: "code-review", before: "claude · claude-opus-5-5 · auto", after: "claude · claude-opus-5-5 · bypassPermissions" }],
  });
  expect(await presets().switchTo("claude", await previewed("claude"))).toMatchObject({ status: "ok", changed: 1 });
});

test("a switch deploys only the changed files, keeps a backup and can be reversed", async () => {
  const before = await readFile(join(hub, "implement.yml"), "utf8");
  let deployed: string[] = [];
  deploy = async (project) => {
    deployed = await readdir(join(project, ".paseo/triggers"));
    await cp(join(project, ".paseo/triggers"), hub, { recursive: true });
  };
  const result = await presets().switchTo("normal", await previewed("normal"));
  expect(result).toMatchObject({ status: "ok", changed: 12 });
  expect(deployed).toHaveLength(12);
  expect(await presets().status()).toMatchObject({ matches: ["normal"] });
  const backup = result.status === "ok" ? result.backup : "";
  expect(await readFile(join(backup, "implement.yml"), "utf8")).toBe(before);
});

test("a Hub that changed since the preview is not deployed to", async () => {
  const fingerprint = await previewed("glm");
  await writeFile(join(hub, "smoke-hub.yml"), `${trigger("smoke-hub")}# edited\n`);
  const result = await presets().switchTo("glm", fingerprint);
  expect(result).toMatchObject({ status: "error", message: expect.stringContaining("다시 미리보기") });
  expect(deploys.every((args) => args.includes("--dry-run"))).toBe(true);
});

test("a second switch while one runs is refused", async () => {
  const fingerprint = await previewed("glm");
  const shared = presets();
  const first = shared.switchTo("glm", fingerprint);
  expect(await shared.switchTo("glm", fingerprint)).toMatchObject({ status: "error", message: "다른 전환이 진행 중입니다." });
  expect(await first).toMatchObject({ status: "ok", changed: 12 });
  expect(await shared.switchTo("claude", await previewed("claude"))).toMatchObject({ status: "ok" });
});

test("a failed or ineffective deploy names the step and the backup", async () => {
  const fingerprint = await previewed("glm");
  deploy = () => Promise.reject(Object.assign(new Error("Command failed"), { code: 1, stdout: '{"error":"denied"}', stderr: "" }));
  expect(await presets().switchTo("glm", fingerprint)).toMatchObject({
    status: "error",
    message: expect.stringMatching(/Hub deploy 실패\n.*denied[\s\S]*전환 전 트리거: /),
  });
  await rm(backupRoot, { recursive: true });
  deploy = async () => {};
  expect(await presets().switchTo("glm", fingerprint)).toMatchObject({
    status: "error",
    message: expect.stringContaining("glm 프리셋과 다릅니다"),
  });
});

test("a switch that turns a trigger off is reported", async () => {
  const fingerprint = await previewed("glm");
  deploy = async (project) => {
    await cp(join(project, ".paseo/triggers"), hub, { recursive: true });
    const file = join(hub, "implement.yml");
    await writeFile(file, (await readFile(file, "utf8")).replace("enabled: true", "enabled: false"));
  };
  expect(await presets().switchTo("glm", fingerprint)).toMatchObject({
    status: "error",
    message: expect.stringContaining("enabled"),
  });
});

test("the CLI is found where the daemon says the plugin is", async () => {
  expect(await installedDirectory(async () => '[{"id":"x","path":"/x"},{"id":"trigger-preset","path":"/p"}]')).toBe("/p");
  await expect(installedDirectory(async () => "[]")).rejects.toThrow("trigger-preset");
});

test("an error shows stderr first, then stdout, then the message", () => {
  expect(describeError({ stderr: "bad", stdout: "out" })).toBe("bad");
  expect(describeError({ stderr: " ", stdout: "out" })).toBe("out");
  expect(describeError(new Error("boom"))).toBe("boom");
});
