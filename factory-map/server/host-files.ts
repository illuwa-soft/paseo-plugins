/**
 * The one server module allowed to touch the filesystem, and everything it may do there.
 *
 * - make a fresh directory under the OS temp directory, hand it to one caller, and remove it
 *   afterwards whether the caller succeeded or threw;
 * - read the `*.yml` files directly inside such a directory while it is alive;
 * - say whether a path exists, without opening it.
 *
 * Nothing else: no write outside the scratch directory, no read outside it, no read of a file's
 * contents to answer `exists`. `server/read-only.test.ts` holds this module to exactly these calls,
 * and holds every other server module to none.
 */
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

export type YamlFile = { name: string; text: string };

export type HostFiles = {
  /** Runs `use` with a new empty directory and removes the directory once `use` settles. */
  withScratchDir<T>(use: (dir: string) => Promise<T>): Promise<T>;
  /** The `*.yml` / `*.yaml` regular files directly inside a live scratch directory, by name. */
  readYamlFiles(dir: string): Promise<YamlFile[]>;
  exists(path: string): Promise<boolean>;
};

export const SCRATCH_PREFIX = "factory-map-hub-";

const live = new Set<string>();

function isLiveScratch(dir: string): boolean {
  return [...live].some((root) => {
    const rel = relative(root, dir);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  });
}

export const hostFiles: HostFiles = {
  async withScratchDir(use) {
    const dir = await mkdtemp(join(tmpdir(), SCRATCH_PREFIX));
    live.add(dir);
    try {
      return await use(dir);
    } finally {
      live.delete(dir);
      await rm(dir, { recursive: true, force: true });
    }
  },

  async readYamlFiles(dir) {
    if (!isLiveScratch(dir)) throw new Error("readYamlFiles: not a live scratch directory");
    const entries = await readdir(dir, { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    return Promise.all(names.map(async (name) => ({ name, text: await readFile(join(dir, name), "utf8") })));
  },

  async exists(path) {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  },
};
