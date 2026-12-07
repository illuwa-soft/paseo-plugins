import { homedir } from "node:os";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import {
  HUB_ORIGIN,
  type PathRef,
  type SideResult,
  TRIGGER_FIELDS,
  TRIGGER_REPOSITORY,
  type TriggerField,
  type TriggerRow,
  type TriggersResult,
  type TriggerView,
} from "../shared/contracts";
import { commandRunner, describeFailure, type RunScript, tail } from "./command";
import { hostFiles, type HostFiles, type YamlFile } from "./host-files";

const RUN_TIMEOUT_MS = 60_000;

export type LoadTriggersDeps = {
  run?: RunScript;
  files?: HostFiles;
  now?: () => Date;
  /** What `~/` means when checking that a referenced path exists. */
  home?: string;
};

/**
 * One trigger as parsed: the view the screen prints, the comparison key of each field, and the
 * prompt, which stays on the server. The view is text for reading; the key keeps each value's type
 * and array boundaries, so `true` and `"true"`, or `["a, b"]` and `["a", "b"]`, are not equal.
 */
export type ParsedTrigger = { name: string; view: TriggerView; key: Record<TriggerField, string>; prompt: string };

type Side = { status: "ok"; source: string; triggers: ParsedTrigger[] } | Extract<SideResult, { status: "error" }>;

class SideError extends Error {
  constructor(readonly kind: Extract<SideResult, { status: "error" }>["kind"], message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------
// Parsing one trigger file

type Plain = null | boolean | number | string | Plain[] | { [key: string]: Plain };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function render(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(render).join(", ")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${key}: ${render(value[key])}`).join(", ")}}`;
  return String(value);
}

/** JSON with map keys sorted: equal for equal values whatever their key order or quoting in YAML. */
export function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** Every leaf under `value` as `prefix.path: value`; arrays stay whole, maps are walked in key order. */
function leaves(prefix: string, value: unknown): string[] {
  if (!isRecord(value)) return [`${prefix}: ${render(value)}`];
  const keys = Object.keys(value).sort();
  if (keys.length === 0) return [`${prefix}: {}`];
  return keys.flatMap((key) => leaves(`${prefix}.${key}`, value[key]));
}

const HEADING = /^(?:#{1,6}\s+\S.*|\[[^\]]+\]|\S[^:]{0,39}:)$/;

/** The prompt's section lines: markdown headings, `[bracketed]` lines, and short `label:` lines. */
export function promptHeadings(prompt: string): string[] {
  return prompt
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => HEADING.test(line));
}

const HOME_REF = /(?:~|\$HOME|\$\{HOME\})(\/[A-Za-z0-9._@+\-/]*)/g;

/** `~/…`, `$HOME/…` and `${HOME}/…` paths in order of first appearance, written as `~/…`. */
export function homeRefs(prompt: string): string[] {
  const found: string[] = [];
  [...prompt.matchAll(HOME_REF)].forEach((match) => {
    const rest = (match[1] ?? "").replace(/\.+$/, "");
    if (rest === "/" || rest === "") return;
    const path = `~${rest}`;
    if (!found.includes(path)) found.push(path);
  });
  return found;
}

/**
 * Parses one trigger YAML. Throws a `SideError` whose message names the file and the YAML error's
 * code and position, never the source text around it.
 */
export function parseTrigger(file: YamlFile): ParsedTrigger {
  const doc = parseDocument(file.text, { prettyErrors: false });
  const first = doc.errors[0];
  if (first) {
    const at = first.linePos?.[0];
    throw new SideError("yaml", `${file.name}: ${first.code}${at ? ` (${at.line}:${at.col})` : ""}`);
  }
  const root = doc.toJS({ maxAliasCount: 50 }) as Plain;
  if (!isRecord(root)) throw new SideError("schema", `${file.name}: 최상위가 map이 아닙니다`);

  const run = isRecord(root.run) ? root.run : {};
  const agent = isRecord(run.agent) ? run.agent : {};
  const github = isRecord(run.github) ? run.github : {};
  const on = isRecord(root.on) ? root.on : {};
  const prompt = typeof run.prompt === "string" ? run.prompt : "";
  const part = (value: unknown) => (value === undefined || value === null ? "-" : String(value));
  const events = Object.keys(on).sort();
  const headings = promptHeadings(prompt);

  return {
    name: typeof root.name === "string" ? root.name : file.name.replace(/\.ya?ml$/, ""),
    prompt,
    view: {
      enabled: typeof root.enabled === "boolean" ? root.enabled : null,
      on: events,
      filters: events.flatMap((event) => leaves(event, on[event])),
      agent: [agent.provider, agent.model, agent.mode, agent.thinkingOptionId].map(part).join(" · "),
      repos: Array.isArray(github.repositories) ? github.repositories.map(String) : [],
      headings,
    },
    key: {
      enabled: canonical(root.enabled),
      on: canonical(events),
      filters: canonical(on),
      agent: canonical([agent.provider, agent.model, agent.mode, agent.thinkingOptionId]),
      repos: canonical(github.repositories),
      headings: canonical(headings),
    },
  };
}

function parseAll(files: YamlFile[]): ParsedTrigger[] {
  const parsed = files.map(parseTrigger);
  const seen = new Set<string>();
  parsed.forEach((trigger) => {
    if (seen.has(trigger.name)) throw new SideError("schema", `트리거 이름 중복: ${trigger.name}`);
    seen.add(trigger.name);
  });
  return parsed;
}

// ---------------------------------------------------------------------------------------------
// Reading each side

const TREE_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { oid } }
    object(expression: "HEAD:.paseo/triggers") {
      ... on Tree { entries { name type object { ... on Blob { text isBinary } } } }
    }
  }
}`;

const treeSchema = z.object({
  data: z.object({
    repository: z.object({
      defaultBranchRef: z.object({ name: z.string(), target: z.object({ oid: z.string() }) }),
      object: z
        .object({
          entries: z.array(
            z.object({
              name: z.string(),
              type: z.string(),
              object: z.object({ text: z.string().nullable().optional(), isBinary: z.boolean().nullable().optional() }).nullable(),
            }),
          ),
        })
        .nullable(),
    }),
  }),
});

function zodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");
}

function sideError(source: string, error: unknown, label: string): Side {
  if (error instanceof SideError) return { status: "error", source, kind: error.kind, message: error.message };
  return { status: "error", source, ...describeFailure(label, error) };
}

/** The default branch's `.paseo/triggers/*.yml`, read in one GraphQL call so it is one commit. */
export async function readRepoSide(run: RunScript): Promise<Side> {
  const [owner, name] = TRIGGER_REPOSITORY.split("/") as [string, string];
  let source = TRIGGER_REPOSITORY;
  try {
    const output = await run("gh", ["api", "graphql", "-f", `query=${TREE_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(output.stdout);
    } catch {
      throw new SideError("json", `gh api 출력이 JSON이 아닙니다 (${output.stdout.length}자)`);
    }
    const checked = treeSchema.safeParse(parsed);
    if (!checked.success) throw new SideError("schema", `gh api 응답 형식 오류\n${zodIssues(checked.error)}`);
    const repo = checked.data.data.repository;
    source = `${TRIGGER_REPOSITORY}@${repo.defaultBranchRef.name} (${repo.defaultBranchRef.target.oid.slice(0, 7)})`;
    if (repo.object === null) throw new SideError("files", ".paseo/triggers 디렉터리가 없습니다");
    const files = repo.object.entries
      .filter((entry) => entry.type === "blob" && /\.ya?ml$/.test(entry.name))
      .map((entry) => {
        const text = entry.object?.text;
        if (typeof text !== "string") throw new SideError("files", `${entry.name}: 본문을 받지 못했습니다`);
        return { name: entry.name, text };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { status: "ok", source, triggers: parseAll(files) };
  } catch (error) {
    return sideError(source, error, "gh api");
  }
}

const exportSchema = z.object({ exported: z.number(), unchanged: z.number().optional() });

/**
 * The Hub's triggers via `paseo hub export` into a scratch directory that is removed afterwards.
 * The CLI reads its own stored login; this module never names a credential, and passes no key.
 */
export async function readHubSide(run: RunScript, files: HostFiles): Promise<Side> {
  const source = HUB_ORIGIN;
  try {
    const parsed = await files.withScratchDir(async (dir) => {
      const output = await run("paseo", ["hub", "export", "--hub", HUB_ORIGIN, dir, "--json"]);
      let summary: unknown;
      try {
        summary = JSON.parse(output.stdout);
      } catch {
        throw new SideError("json", `paseo hub export 출력이 JSON이 아닙니다 (${output.stdout.length}자)`);
      }
      const checked = exportSchema.safeParse(summary);
      if (!checked.success) throw new SideError("schema", `paseo hub export 응답 형식 오류\n${zodIssues(checked.error)}`);
      let yamlFiles: YamlFile[];
      try {
        yamlFiles = await files.readYamlFiles(dir);
      } catch (error) {
        throw new SideError("files", `내보낸 파일을 읽지 못했습니다: ${error instanceof Error ? tail(error.message) : "unknown"}`);
      }
      const expected = checked.data.exported + (checked.data.unchanged ?? 0);
      if (yamlFiles.length !== expected) {
        throw new SideError("files", `내보낸 파일 수가 다릅니다: 파일 ${yamlFiles.length}개, 보고 ${expected}개`);
      }
      return parseAll(yamlFiles);
    });
    return { status: "ok", source, triggers: parsed };
  } catch (error) {
    if (!(error instanceof SideError) && isFsError(error)) {
      return { status: "error", source, kind: "files", message: `임시 디렉터리 오류: ${(error as { code: string }).code}` };
    }
    return sideError(source, error, "paseo hub export");
  }
}

/** A filesystem failure from the scratch directory itself, not from the CLI it ran. */
function isFsError(error: unknown): boolean {
  return isRecord(error) && typeof error.code === "string" && typeof error.syscall === "string" && !("stderr" in error);
}

// ---------------------------------------------------------------------------------------------
// Comparing

/** The fields whose values differ, judged on the comparison keys and never on the printed view. */
export function driftFields(repo: ParsedTrigger, hub: ParsedTrigger): TriggerField[] {
  return TRIGGER_FIELDS.filter((field) => repo.key[field] !== hub.key[field]);
}

/** Rows for every trigger either side has, by name; drift only when both sides were read. */
export function compareTriggers(
  repo: ParsedTrigger[] | null,
  hub: ParsedTrigger[] | null,
): Omit<TriggerRow, "refs">[] {
  const compared = repo !== null && hub !== null;
  const byName = (list: ParsedTrigger[] | null) => new Map((list ?? []).map((trigger) => [trigger.name, trigger]));
  const repoTriggers = byName(repo);
  const hubTriggers = byName(hub);
  const names = [...new Set([...repoTriggers.keys(), ...hubTriggers.keys()])].sort();
  return names.map((name) => {
    const r = repoTriggers.get(name) ?? null;
    const h = hubTriggers.get(name) ?? null;
    return {
      name,
      repo: r?.view ?? null,
      hub: h?.view ?? null,
      drift: compared && r && h ? driftFields(r, h) : [],
      only: compared && (r === null || h === null) ? (r ? "repo" : "hub") : null,
    };
  });
}

function expand(path: string, home: string): string {
  return join(home, path.slice(2));
}

// ---------------------------------------------------------------------------------------------
// The RPC

/**
 * Reads both sides, compares them, and checks the `~/` paths of every trigger the Hub runs.
 *
 * The response carries `TriggerView`s and path references only: no prompt text, no stdout, and on
 * failure stderr cut to its tail. Nothing here logs.
 */
export async function loadTriggers(deps: LoadTriggersDeps = {}): Promise<TriggersResult> {
  const run = deps.run ?? commandRunner(RUN_TIMEOUT_MS);
  const files = deps.files ?? hostFiles;
  const home = deps.home ?? homedir();
  const ranAt = (deps.now ?? (() => new Date()))().toISOString();

  const [repo, hub] = await Promise.all([readRepoSide(run), readHubSide(run, files)]);
  const rows = compareTriggers(repo.status === "ok" ? repo.triggers : null, hub.status === "ok" ? hub.triggers : null);
  const prompts = new Map(
    hub.status === "ok" ? hub.triggers.filter((t) => t.view.enabled === true).map((t) => [t.name, t.prompt]) : [],
  );

  const triggers = await Promise.all(
    rows.map(async (row): Promise<TriggerRow> => {
      const prompt = prompts.get(row.name);
      const refs: PathRef[] =
        prompt === undefined
          ? []
          : await Promise.all(homeRefs(prompt).map(async (path) => ({ path, exists: await files.exists(expand(path, home)) })));
      return { ...row, refs };
    }),
  );

  const summary = (side: Side): SideResult =>
    side.status === "ok" ? { status: "ok", source: side.source, count: side.triggers.length } : side;
  return { ranAt, repo: summary(repo), hub: summary(hub), compared: repo.status === "ok" && hub.status === "ok", triggers };
}
