import { mkdir, readFile, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** A run that holds the lock longer than this is treated as dead. run.sh finishes in minutes. */
export const STALE_LOCK_MS = 3 * 60 * 60_000;

type Owner = { pid: number; startedAt: string };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function isStale(path: string, now: number, staleMs: number): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  if (!info) return true;
  const owner = await readFile(join(path, "owner.json"), "utf8")
    .then((text) => JSON.parse(text) as Owner)
    .catch(() => null);
  if (owner && typeof owner.pid === "number" && !alive(owner.pid)) return true;
  // run.sh's lock has no owner file; only its age can show it was left behind.
  return now - info.mtimeMs > staleMs;
}

async function remove(path: string) {
  await unlink(join(path, "owner.json")).catch(() => undefined);
  await rmdir(path);
}

/**
 * Takes the `mkdir` lock run.sh uses. Returns the release function, or null when another run
 * holds it. A lock whose owner process is gone, or older than `staleMs`, is cleared once.
 */
export async function acquireLock(
  path: string,
  options: { now?: number; staleMs?: number } = {},
): Promise<(() => Promise<void>) | null> {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? STALE_LOCK_MS;
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt > 0 || !(await isStale(path, now, staleMs))) return null;
      console.error(`[session-cleanup] clearing stale lock ${path}`);
      await remove(path).catch(() => undefined);
      continue;
    }
    const owner: Owner = { pid: process.pid, startedAt: new Date(now).toISOString() };
    await writeFile(join(path, "owner.json"), JSON.stringify(owner));
    return () => remove(path).catch(() => undefined);
  }
  return null;
}
