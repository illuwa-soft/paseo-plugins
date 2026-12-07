import { link, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Durable file placement shared by the stores. Both operations write `text` to a fresh staged file
 * in `directory` (created exclusively, mode 0600), fsync it, place it at `target`, and then fsync
 * the directory as the caller asks. The staged file is removed on every path, success or failure,
 * so a failure at any step leaves the target as it was and no staged file behind. A failing
 * directory fsync is thrown, never swallowed.
 */

/** The staged file's name is `${prefix}${uuid}${suffix}`; cleanup and listings match on it. */
export interface StagedName { prefix: string; suffix?: string }

/** Test and caller seams around the placement step. */
export interface PlacementHooks {
  /** Runs after the staged file is synced and closed, before the link or rename. */
  beforePlace?(): Promise<void>;
  /** Runs after the link or rename succeeded, before the directory fsync. */
  afterPlace?(): Promise<void>;
}

interface CommonOptions {
  staged: StagedName;
  /** Creates `directory` (recursive, mode 0700) before staging. */
  createDirectory?: boolean;
  hooks?: PlacementHooks;
}

export interface WriteOnceOptions extends CommonOptions {
  /** "placed": only after this call linked the target; "always": also when the target already existed. */
  syncDirectory: "placed" | "always";
  /** "report" returns false for an existing target; "throw" rethrows the link's EEXIST error as is. */
  onExisting?: "report" | "throw";
}

export interface ReplaceOptions extends CommonOptions {
  /** Whether the directory is fsynced after the rename. */
  syncDirectory: boolean;
}

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function staged<T>(directory: string, text: string, options: CommonOptions, place: (temporary: string) => Promise<T>): Promise<T> {
  if (options.createDirectory) await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `${options.staged.prefix}${randomUUID()}${options.staged.suffix ?? ""}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    await options.hooks?.beforePlace?.();
    return await place(temporary);
  } finally { await rm(temporary, { force: true }); }
}

/**
 * Creates `target` once by hard-linking the synced staged file to it. Returns true when this call
 * created it. When the target already exists, the existing file is left untouched and the call
 * returns false, or rethrows the EEXIST error with `onExisting: "throw"`.
 */
export async function writeOnce(directory: string, target: string, text: string, options: WriteOnceOptions): Promise<boolean> {
  return staged(directory, text, options, async (temporary) => {
    let placed: boolean;
    try { await link(temporary, target); placed = true; }
    catch (error) {
      if (!isCode(error, "EEXIST") || options.onExisting === "throw") throw error;
      placed = false;
    }
    if (placed) await options.hooks?.afterPlace?.();
    if (placed || options.syncDirectory === "always") await syncDirectory(directory);
    return placed;
  });
}

/** Replaces `target` atomically by renaming the synced staged file over it. */
export async function replaceAtomically(directory: string, target: string, text: string, options: ReplaceOptions): Promise<void> {
  await staged(directory, text, options, async (temporary) => {
    await rename(temporary, target);
    await options.hooks?.afterPlace?.();
    if (options.syncDirectory) await syncDirectory(directory);
  });
}
