/**
 * Reads and switches the model preset of the Hub's triggers.
 *
 * The CLI in `scripts/trigger-preset` owns what a preset means and which lines it rewrites; `paseo hub`
 * owns the Hub and its stored login. This module only runs them in the order a switch needs, and is the
 * only place that calls `paseo hub deploy` without `--dry-run`.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Change,
  HUB_ORIGIN,
  type HubStatus,
  type Preset,
  type PreviewResult,
  type SessionsResult,
  type StatusResult,
  type SwitchResult,
} from "../shared/contracts";
import { describeError, type Run } from "./command";

const PLUGIN_ID = "trigger-preset";

export type PresetsOptions = {
  run: Run;
  /** Where `scripts/trigger-preset` is. */
  pluginDirectory: () => Promise<string>;
  backupRoot?: string;
  now?: () => Date;
};

/** Paseo runs the server half from memory, so only the daemon knows the plugin's directory. */
export async function installedDirectory(run: Run): Promise<string> {
  const plugins: unknown = JSON.parse(await run("paseo", ["plugin", "ls", "--json"]));
  const found = (Array.isArray(plugins) ? plugins : []).find((plugin) => plugin?.id === PLUGIN_ID);
  if (typeof found?.path !== "string") throw new Error(`paseo plugin ls에 ${PLUGIN_ID}의 위치가 없습니다.`);
  return found.path;
}

/** Reads the CLI's `status` output. */
export function parseStatus(text: string): HubStatus {
  const status: HubStatus = { matches: [], triggers: [], unmanaged: [] };
  text.split("\n").map((line) => {
    const trigger = /^(owner|review) ([\w-]+): (\{.*\})$/.exec(line);
    const matches = /^일치 프리셋: (.+)$/.exec(line);
    const unmanaged = /^관리 밖: (.+)$/.exec(line);
    if (trigger) {
      const agent = JSON.parse(trigger[3] ?? "{}") as Record<string, string>;
      status.triggers.push({
        role: trigger[1] === "owner" ? "owner" : "review",
        name: trigger[2] ?? "",
        agent: [agent.provider, agent.model, agent.thinkingOptionId].filter(Boolean).join(" · "),
      });
    } else if (matches) status.matches = (matches[1] ?? "").split(", ");
    else if (unmanaged) status.unmanaged.push(unmanaged[1] ?? "");
  });
  if (status.triggers.length === 0) throw new Error("trigger-preset status가 트리거를 하나도 출력하지 않았습니다.");
  return status;
}

type Files = Map<string, string>;

async function readExport(dir: string): Promise<Files> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".yml")).sort();
  return new Map(await Promise.all(names.map(async (name) => [name, await readFile(join(dir, name), "utf8")] as const)));
}

function fingerprintOf(files: Files): string {
  return createHash("sha256").update(JSON.stringify([...files])).digest("hex");
}

/** `name=enabled` per trigger: a switch must not turn anything on or off. */
function enabledOf(files: Files): string {
  return [...files].map(([name, text]) => `${name}=${/^enabled:\s*(\S+)/m.exec(text)?.[1] ?? "-"}`).join("\n");
}

function failure(error: unknown): { status: "error"; message: string } {
  return { status: "error", message: error instanceof StepError ? error.message : describeError(error) };
}

class StepError extends Error {}

/** Names the step a command failed in; the screen shows only this text. */
async function step<T>(label: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof StepError) throw error;
    throw new StepError(`${label} 실패\n${describeError(error)}`);
  }
}

export function createPresets(options: PresetsOptions) {
  const { run } = options;
  const backupRoot = options.backupRoot ?? join(homedir(), "paseo-hub-backups");
  const now = options.now ?? (() => new Date());
  let switching = false;

  async function cli(args: string[]): Promise<string> {
    return run("python3", ["-I", join(await options.pluginDirectory(), "scripts", "trigger-preset"), ...args]);
  }

  async function withScratch<T>(use: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "trigger-preset-"));
    try {
      return await use(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function exportHub(dir: string): Promise<Files> {
    await step("Hub export", run("paseo", ["hub", "export", dir, "--hub", HUB_ORIGIN, "--json"]));
    return readExport(dir);
  }

  function statusOf(dir: string): Promise<HubStatus> {
    return step("상태 읽기", cli(["status", "--from", dir]).then(parseStatus));
  }

  /**
   * Exports the Hub into `scratch/before` and lays out only the files the preset changes as a project
   * that `paseo hub deploy` can run in, checked with `--dry-run`.
   */
  async function prepare(preset: Preset, scratch: string) {
    const before = join(scratch, "before");
    const after = join(scratch, "after");
    const project = join(scratch, "project");
    const files = await exportHub(before);
    const current = await statusOf(before);
    const fingerprint = fingerprintOf(files);
    const output = await step("프리셋 적용", cli(["apply", preset, "--from", before, "--out", after]));
    if (output.startsWith("no-op")) return { before, project, files, fingerprint, changes: [] as Change[] };

    const next = await statusOf(after);
    const changes = current.triggers.flatMap(({ name, agent }) => {
      const target = next.triggers.find((trigger) => trigger.name === name)?.agent ?? "";
      return target === agent ? [] : [{ name, before: agent, after: target }];
    });
    const rewritten = await readExport(after);
    const triggers = join(project, ".paseo", "triggers");
    await mkdir(triggers, { recursive: true });
    await Promise.all(
      [...rewritten]
        .filter(([name, text]) => files.get(name) !== text)
        .map(([name]) => cp(join(after, name), join(triggers, name))),
    );
    await step("Hub dry-run", run("paseo", ["hub", "deploy", "--hub", HUB_ORIGIN, "--dry-run", "--json"], project));
    return { before, project, files, fingerprint, changes };
  }

  async function backUp(from: string): Promise<string> {
    const stamp = now().toISOString().replace(/[-:.]/g, "").replace("T", "-");
    const backup = join(backupRoot, `${stamp}-trigger-preset`);
    await mkdir(backupRoot, { recursive: true });
    await cp(from, backup, { recursive: true, errorOnExist: true, force: false });
    return backup;
  }

  return {
    async status(): Promise<StatusResult> {
      try {
        return await withScratch(async (scratch) => {
          const dir = join(scratch, "before");
          await exportHub(dir);
          return { status: "ok", ...(await statusOf(dir)) };
        });
      } catch (error) {
        return failure(error);
      }
    },

    async preview(preset: Preset): Promise<PreviewResult> {
      try {
        return await withScratch(async (scratch) => {
          const { fingerprint, changes } = await prepare(preset, scratch);
          return { status: "ok", fingerprint, changes };
        });
      } catch (error) {
        return failure(error);
      }
    },

    async switchTo(preset: Preset, fingerprint: string): Promise<SwitchResult> {
      if (switching) return { status: "error", message: "다른 전환이 진행 중입니다." };
      switching = true;
      try {
        return await withScratch(async (scratch): Promise<SwitchResult> => {
          const plan = await prepare(preset, scratch);
          if (plan.fingerprint !== fingerprint) {
            return { status: "error", message: "미리보기 뒤에 Hub 트리거가 바뀌었습니다. 다시 미리보기 하세요." };
          }
          if (plan.changes.length === 0) return { status: "error", message: "이미 이 프리셋입니다." };

          const backup = await step("백업", backUp(plan.before));
          const note = `전환 전 트리거: ${backup}\n복구: 그 안의 *.yml을 빈 폴더의 .paseo/triggers/에 복사하고 paseo hub deploy`;
          try {
            await step("Hub deploy", run("paseo", ["hub", "deploy", "--hub", HUB_ORIGIN, "--json"], plan.project));
            const readBack = join(scratch, "readback");
            const files = await exportHub(readBack);
            const { matches } = await statusOf(readBack);
            if (!matches.includes(preset)) throw new StepError(`전환 뒤 Hub가 ${preset} 프리셋과 다릅니다.`);
            if (enabledOf(files) !== enabledOf(plan.files)) throw new StepError("전환 뒤 트리거의 enabled 값이 달라졌습니다.");
          } catch (error) {
            return { status: "error", message: `${failure(error).message}\n${note}` };
          }
          return { status: "ok", backup, changed: plan.changes.length };
        });
      } catch (error) {
        return failure(error);
      } finally {
        switching = false;
      }
    },

    async sessions(preset: Preset): Promise<SessionsResult> {
      try {
        return { status: "ok", text: (await step("세션 조회", cli(["sessions", preset]))).trim() };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
