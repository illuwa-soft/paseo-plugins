/**
 * The plugin only reads. This pins that statically: one module, `server/host-files.ts`, may import
 * `fs`, and the only write calls it may make are `mkdtemp` and `rm` — the scratch directory the Hub
 * export lands in, removed afterwards. No other server-side module imports `fs` at all, and none
 * calls a write, delete, rename or link API by name. Tests are excluded; they may read fixtures.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const WRITE_CALLS = [
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "createWriteStream", "write", "writeSync",
  "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync",
  "rename", "renameSync", "symlink", "symlinkSync", "link", "linkSync",
  "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "copyFile", "copyFileSync", "cp", "cpSync",
  "truncate", "truncateSync", "chmod", "chmodSync", "chown", "chownSync", "utimes", "utimesSync",
  "open", "openSync",
];
const CALL = new RegExp(`(?<![\\w$])(${WRITE_CALLS.join("|")})\\s*\\(`, "g");
const FS_IMPORT = /\b(?:from|import|require)\s*\(?\s*["'](?:node:)?fs(?:\/promises)?["']/g;

/** Comments and string contents blanked, so prose and messages cannot look like calls. */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (match) => " ".repeat(match.length))
    .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, (match) => `${match[0]}${" ".repeat(match.length - 2)}${match[0]}`);
}

export function violations(source: string): string[] {
  const found = [...code(source).matchAll(CALL)].map((match) => `${match[1]}(`);
  found.push(...[...source.matchAll(FS_IMPORT)].map((match) => match[0]));
  return found;
}

function serverFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "fixtures" ? [] : walk(path);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
    });
  return [join(PLUGIN_ROOT, "index.server.ts"), ...walk(join(PLUGIN_ROOT, "server")), ...walk(join(PLUGIN_ROOT, "shared"))];
}

/** The single exception, and exactly what it may do. */
const HOST_FILES = "server/host-files.ts";
const HOST_FILES_ALLOWED = ["mkdtemp(", "rm(", 'from "node:fs/promises"'];

describe("read-only server", () => {
  it("scans the entry, the planner, the trigger reader and the shared contracts", () => {
    const names = serverFiles().map((path) => relative(PLUGIN_ROOT, path));
    expect(names).toEqual(
      expect.arrayContaining(["index.server.ts", "server/plan.ts", "server/triggers.ts", HOST_FILES, "shared/contracts.ts"]),
    );
  });

  it("has no fs import and no write, delete, rename or link call outside host-files", () => {
    const found = serverFiles()
      .filter((path) => relative(PLUGIN_ROOT, path) !== HOST_FILES)
      .flatMap((path) => violations(readFileSync(path, "utf8")).map((hit) => `${relative(PLUGIN_ROOT, path)}: ${hit}`));
    expect(found).toEqual([]);
  });

  it("lets host-files make and remove its scratch directory and nothing else", () => {
    const found = violations(readFileSync(join(PLUGIN_ROOT, HOST_FILES), "utf8"));
    expect(found.sort()).toEqual([...HOST_FILES_ALLOWED].sort());
  });

  it("would catch the calls and imports it forbids", () => {
    const sample = [
      'import { readFile } from "node:fs/promises";',
      'const fs = require("fs");',
      "await writeFile(path, text);",
      "fs.rmSync(dir, { recursive: true });",
      "await rename(a, b); symlink(a, b); mkdir (dir);",
      '// writeFile( in a comment is fine',
      'const label = "rm(";',
    ].join("\n");
    expect(violations(sample)).toEqual([
      "writeFile(", "rmSync(", "rename(", "symlink(", "mkdir(",
      'from "node:fs/promises"', 'require("fs"',
    ]);
  });
});
