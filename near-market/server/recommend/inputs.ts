import { link, mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { operatorInputs, type JobInputsEdit, type MyselfEdit, type OperatorInputsDocument, type SemanticJudgment } from "../../shared/economics";
import { canonical, sha256 } from "./canonical";

export interface InputsEdit {
  baseRevision: number;
  job?: { jobId: string; inputs: JobInputsEdit } | undefined;
  myself?: MyselfEdit | undefined;
}

export type SaveResult = { status: "saved"; revision: number; savedAt: string } | { status: "conflict"; revision: number };

const NAME = /^rev-(\d{6,})\.json$/;
const fileName = (revision: number) => `rev-${String(revision).padStart(6, "0")}.json`;

/**
 * A manual judgment typed in the screen has no evidence hash; it gets one over its own content so
 * the decision record can still tell two judgments apart.
 */
function withEvidence(jobId: string, judgment: SemanticJudgment): SemanticJudgment {
  if (judgment.evidenceHash.trim() !== "") return judgment;
  const { evidenceHash: _hash, ...content } = judgment;
  return { ...judgment, evidenceHash: sha256(canonical({ jobId, ...content })) };
}

/**
 * Operator inputs for one profile as numbered revisions. Every save writes the next revision as a
 * new file and nothing removes one, so each earlier revision stays readable. Two saves from the
 * same base race on the same file name; `link` lets one win and the other reports a conflict.
 */
export class InputStore {
  constructor(readonly root: string, private readonly now: () => Date = () => new Date()) {}
  private get directory() { return join(this.root, "inputs"); }

  async revisions(): Promise<number[]> {
    const entries = await readdir(this.directory).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [] as string[];
      throw error;
    });
    return entries.map((name) => NAME.exec(name)?.[1]).filter((value): value is string => value !== undefined).map(Number).sort((a, b) => a - b);
  }

  async read(revision: number): Promise<OperatorInputsDocument> {
    return operatorInputs.parse(JSON.parse(await readFile(join(this.directory, fileName(revision)), "utf8")));
  }

  async latest(): Promise<OperatorInputsDocument | null> {
    const revision = (await this.revisions()).at(-1);
    return revision === undefined ? null : await this.read(revision);
  }

  async save(edit: InputsEdit): Promise<SaveResult> {
    const current = await this.latest();
    const revision = current?.revision ?? 0;
    if (edit.baseRevision !== revision) return { status: "conflict", revision };
    const savedAt = this.now().toISOString();
    const jobs = { ...current?.jobs };
    if (edit.job) {
      const { jobId, inputs } = edit.job;
      jobs[jobId] = { ...inputs, judgments: inputs.judgments.map((judgment) => withEvidence(jobId, judgment)), updatedAt: savedAt };
    }
    let myself = current?.myself ?? null;
    if (edit.myself) {
      // The confirmation time is when the operator last stated the list complete; it clears when they withdraw it.
      const confirmedAt = edit.myself.complete ? savedAt : null;
      myself = { commitments: edit.myself.commitments, complete: edit.myself.complete, confirmedAt, updatedAt: savedAt };
    }
    const document = operatorInputs.parse({ revision: revision + 1, savedAt, jobs, myself });
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `.rev-${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(document)); await file.sync(); } finally { await file.close(); }
      try { await link(temporary, join(this.directory, fileName(document.revision))); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") return { status: "conflict", revision: document.revision };
        throw error;
      }
      const handle = await open(this.directory, "r");
      try { await handle.sync(); } finally { await handle.close(); }
    } finally { await rm(temporary, { force: true }); }
    return { status: "saved", revision: document.revision, savedAt };
  }
}
