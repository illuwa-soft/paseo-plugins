import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Age after which a lock with no owner file is treated as left behind.
 *
 * run.sh takes the same lock with a bare `mkdir`, writes no pid, and only removes it from an EXIT
 * trap, so a run.sh killed with SIGKILL leaves it forever and nothing tells a live run from a dead
 * one. A run is a `paseo ls` plus at most a few dozen archive calls, minutes in practice and bounded
 * by the 15-minute planner timeout plus per-command timeouts. A whole day is far beyond any real
 * run, so a lock that old is not a live run; the cost of the bound is at most one day of skipped
 * cleanup, never two runs at once.
 */
export const ORPHAN_LOCK_MS = 24 * 60 * 60_000;

/** A reclaim guard left by a process that died mid-reclaim (a window of a few milliseconds). */
const ORPHAN_GUARD_MS = 60_000;

const OWNER_FILE = "owner.json";

type Owner = { pid: number; token: string; startedAt: string };

export type LockOptions = {
  now?: number;
  orphanMs?: number;
  /** Process liveness probe; tests replace it. */
  isAlive?: (pid: number) => boolean;
};

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readOwner(path: string): Promise<Owner | null> {
  try {
    const owner = JSON.parse(await readFile(join(path, OWNER_FILE), "utf8")) as Partial<Owner>;
    return typeof owner.pid === "number" && typeof owner.token === "string" ? (owner as Owner) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the directory at `path` is a lock nobody holds any more, and which inode that verdict is
 * about. A recorded owner decides on its own: dead pid means stale, live pid means held, however
 * old. Without an owner file (run.sh, or our own lock in the instant before its owner file lands)
 * only an age beyond `orphanMs` makes it stale.
 */
async function staleInode(
  path: string,
  options: Required<Pick<LockOptions, "now" | "orphanMs" | "isAlive">>,
): Promise<number | null> {
  const info = await stat(path).catch(() => null);
  if (!info) return null;
  const owner = await readOwner(path);
  if (owner) return options.isAlive(owner.pid) ? null : info.ino;
  return options.now - info.mtimeMs > options.orphanMs ? info.ino : null;
}

async function writeOwner(path: string, owner: Owner) {
  await writeFile(join(path, OWNER_FILE), JSON.stringify(owner));
}

/** Moves a directory aside under a unique name, then deletes it; returns the moved inode. */
async function tombstone(path: string): Promise<{ ino: number; tomb: string } | null> {
  const tomb = `${path}.stale-${process.pid}-${randomUUID()}`;
  try {
    await rename(path, tomb);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const info = await stat(tomb);
  return { ino: info.ino, tomb };
}

/**
 * Clears a stale lock at `path` while holding `<path>.reclaim`, so two contenders never both
 * reclaim. Returns true when the stale lock is gone and the caller may try `mkdir` again.
 */
async function reclaim(
  path: string,
  options: Required<Pick<LockOptions, "now" | "orphanMs" | "isAlive">>,
): Promise<boolean> {
  const guard = `${path}.reclaim`;
  const token = randomUUID();
  try {
    await mkdir(guard);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Someone else is reclaiming. A guard left by a dead reclaimer is cleared here, but this
    // call still loses; the next scheduled run takes the lock.
    if ((await staleInode(guard, { ...options, orphanMs: ORPHAN_GUARD_MS })) !== null) {
      const moved = await tombstone(guard);
      if (moved) await rm(moved.tomb, { recursive: true, force: true });
    }
    return false;
  }
  try {
    await writeOwner(guard, { pid: process.pid, token, startedAt: new Date(options.now).toISOString() });
    // Judge again under the guard: the lock may have been released and retaken meanwhile.
    const ino = await staleInode(path, options);
    if (ino === null) return false;
    const moved = await tombstone(path);
    if (!moved) return true;
    if (moved.ino !== ino) {
      // A different, fresh lock was moved. Put it back; never delete what was not judged stale.
      await rename(moved.tomb, path).catch((error) =>
        console.error(`[session-cleanup] could not restore lock ${path}: ${String(error)}`),
      );
      return false;
    }
    console.error(`[session-cleanup] cleared stale lock ${path}`);
    await rm(moved.tomb, { recursive: true, force: true });
    return true;
  } finally {
    if ((await readOwner(guard))?.token === token) {
      await unlink(join(guard, OWNER_FILE)).catch(() => undefined);
      await rmdir(guard).catch(() => undefined);
    }
  }
}

/**
 * Takes the `mkdir` lock run.sh uses. Returns the release function, or null when another run
 * holds it. A lock is only reclaimed when it is provably dead (see `staleInode`), and release
 * removes the lock only while it is still ours.
 */
export async function acquireLock(path: string, options: LockOptions = {}): Promise<(() => Promise<void>) | null> {
  const resolved = {
    now: options.now ?? Date.now(),
    orphanMs: options.orphanMs ?? ORPHAN_LOCK_MS,
    isAlive: options.isAlive ?? processAlive,
  };
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt > 0 || !(await reclaim(path, resolved))) return null;
      continue;
    }
    const owner: Owner = { pid: process.pid, token: randomUUID(), startedAt: new Date(resolved.now).toISOString() };
    await writeOwner(path, owner);
    return async () => {
      const current = await readOwner(path);
      if (current?.token !== owner.token) {
        console.error(`[session-cleanup] lock ${path} is no longer ours; leaving it`);
        return;
      }
      await unlink(join(path, OWNER_FILE)).catch(() => undefined);
      await rmdir(path).catch(() => undefined);
    };
  }
  return null;
}
