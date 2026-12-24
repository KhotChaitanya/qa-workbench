// Per-job AI workspace (F2-01a, design §2.2 steps 2-3 and §3.1): <dataRoot>/.jobs/<jobId>/ holds
// TASK.md, inputs/ (copies; Word files converted to Markdown) and an empty out/. The agent is started
// with this folder as its working directory and may read it all and write only out/ (F2-01b settings).
// - The pre-job source/ baseline (end gate 3) is taken first and kept with the job's metadata in
//   .jobs/<jobId>.json, beside the workspace, so the agent cannot read or change it.
// - Inputs come only from the job's own project folder, never source/ (Knowledge jobs get it read-only
//   through --add-dir) or hidden folders such as .approvals/; FileStore refuses links and paths outside.
// - Input names are plain relative names: no hidden files, no agent configuration (CLAUDE.md, ...).
// - A CLAUDE.md in the data folder fails the job; one above the data folder is recorded for the
//   adapter's start gate (S-01: --restricted / --setting-sources "" exclude it on macOS).
// - A failed job's workspace is kept for diagnosis and removed by sweep() after 7 days (design §2.2).
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import type { FileStore } from '../fileStore';
import type { JobContext } from '../jobs/jobRunner';
import type { SourceBaseline } from '../source/sourceSync';
import { DocxError, docxToMarkdown } from '../docs/docxToMarkdown';

export const JOBS_DIR = '.jobs';
export const KEEP_FAILED_MS = 7 * 24 * 60 * 60 * 1000;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,99}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
/** Files Claude Code treats as instructions or configuration; never written into a workspace. */
const AGENT_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md']);
const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md'];
/** Project folders an input may never be copied from. */
const NOT_INPUTS = new Set(['source']);

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/** `from` is relative to the project folder (apps/<slug>/); `text` is written as given. */
export type WorkspaceInput = { as: string; from: string } | { as: string; text: string };

export interface WorkspaceRequest {
  slug: string;
  /** Job type, recorded for diagnosis (e.g. "test-cases"). */
  type: string;
  /** TASK.md content. */
  task: string;
  inputs: WorkspaceInput[];
}

export interface WorkspaceMeta {
  jobId: string;
  slug: string;
  type: string;
  createdAt: string;
  inputs: { as: string; from: string | null; converted: boolean; bytes: number }[];
  /** source/ before the job (design §3.1 end gate 3). */
  baseline: SourceBaseline;
  /** CLAUDE.md files above the data folder (for the start gate). */
  instructionsAbove: string[];
}

export interface JobWorkspace {
  /** Absolute workspace folder: the agent's working directory. */
  dir: string;
  /** Data-root relative: .jobs/<jobId> */
  rel: string;
  meta: WorkspaceMeta;
}

export interface WorkspaceOptions {
  now?: () => Date;
  /** All inputs together, in bytes (after conversion). */
  maxInputBytes?: number;
  maxInputs?: number;
  /** One input file as read from the project. */
  maxFileBytes?: number;
  maxTaskBytes?: number;
}

/** Checks an input name (`as`); returns it with a .docx extension turned into .md when converted. */
export function inputName(as: string, converted: boolean): string {
  const segs = as.split('/');
  if (!as || segs.length > 4) throw new WorkspaceError(`Input name "${as}" must be a relative name with at most 4 parts.`);
  for (const s of segs) {
    if (!NAME_RE.test(s) || s.endsWith('.') || s.endsWith(' ')) throw new WorkspaceError(`Input name "${as}" may use letters, digits, spaces and . _ ( ) + - (no hidden names).`);
    if (WINDOWS_RESERVED.test(s)) throw new WorkspaceError(`Input name "${as}" is reserved on Windows.`);
    if (AGENT_FILES.has(s.toLowerCase())) throw new WorkspaceError(`Input name "${as}" is an agent instruction file and is never written into a job.`);
  }
  return converted ? as.replace(/\.docx$/i, '.md') : as;
}

/** Checks a project-relative source path; returns its segments. */
export function inputSource(from: string): string[] {
  const segs = from.split('/');
  if (!from || from.startsWith('/') || from.includes('\\') || segs.some((s) => s === '' || s === '.' || s === '..')) throw new WorkspaceError(`Input "${from}" must be a path inside the project.`);
  if (segs.some((s) => s.startsWith('.'))) throw new WorkspaceError(`Input "${from}" is in a hidden folder.`);
  if (NOT_INPUTS.has((segs[0] ?? '').toLowerCase())) throw new WorkspaceError(`Input "${from}" is in source/; jobs read source code through their read-only source folder.`);
  return segs;
}

export class JobWorkspaces {
  constructor(
    private readonly store: () => FileStore,
    /** SourceSync.baseline (F1-05c). */
    private readonly baseline: (ctx: JobContext<unknown>, slug: string) => Promise<SourceBaseline>,
    private readonly o: WorkspaceOptions = {},
  ) {}

  /** Records the source/ baseline, then builds .jobs/<jobId>/. A partly built workspace is removed again. */
  async create(ctx: JobContext<unknown>, req: WorkspaceRequest): Promise<JobWorkspace> {
    const jobId = ctx.jobId;
    if (!JOB_ID_RE.test(jobId)) throw new WorkspaceError('invalid job id');
    const store = this.store();
    const rel = `${JOBS_DIR}/${jobId}`;
    const maxTask = this.o.maxTaskBytes ?? 256 * 1024;
    if (!req.task.trim()) throw new WorkspaceError('The job has no task.');
    if (Buffer.byteLength(req.task) > maxTask) throw new WorkspaceError(`TASK.md is larger than ${maxTask} bytes.`);
    if (req.inputs.length > (this.o.maxInputs ?? 200)) throw new WorkspaceError(`A job takes at most ${this.o.maxInputs ?? 200} inputs.`);
    const seen = new Set<string>();
    for (const i of req.inputs) {
      const name = inputName(i.as, 'from' in i && /\.docx$/i.test(i.from)).toLowerCase();
      if (seen.has(name)) throw new WorkspaceError(`Two inputs are named "${i.as}".`);
      seen.add(name);
      if ('from' in i) inputSource(i.from);
    }
    for (const f of INSTRUCTION_FILES) {
      for (const dir of ['', JOBS_DIR]) {
        if (await store.exists(dir ? `${dir}/${f}` : f)) throw new WorkspaceError(`Remove ${dir ? `${dir}/` : ''}${f} from the data folder: AI jobs must not load instructions from it.`);
      }
    }
    if (await store.exists(rel)) throw new WorkspaceError(`The workspace of job ${jobId} already exists.`);

    const baseline = await this.baseline(ctx, req.slug);
    ctx.signal.throwIfAborted();
    const meta: WorkspaceMeta = { jobId, slug: req.slug, type: req.type, createdAt: (this.o.now?.() ?? new Date()).toISOString(), inputs: [], baseline, instructionsAbove: await this.instructionsAbove(store) };
    try {
      await store.writeAtomic(`${rel}/TASK.md`, req.task);
      await store.ensureDir(`${rel}/inputs`);
      await store.ensureDir(`${rel}/out`);
      let total = 0;
      const maxTotal = this.o.maxInputBytes ?? 200 * 1024 * 1024;
      for (const i of req.inputs) {
        ctx.signal.throwIfAborted();
        const from = 'from' in i ? i.from : null;
        let content: Buffer;
        let converted = false;
        if (from !== null) {
          const raw = await store.readBytes(store.projectPath(req.slug, ...inputSource(from)), this.o.maxFileBytes ?? 64 * 1024 * 1024);
          if (/\.docx$/i.test(from)) {
            try {
              content = Buffer.from(docxToMarkdown(raw), 'utf8');
            } catch (e) {
              throw new WorkspaceError(`${from}: ${e instanceof DocxError ? e.message : 'cannot be converted to Markdown'}`);
            }
            converted = true;
          } else content = raw;
        } else content = Buffer.from('text' in i ? i.text : '', 'utf8');
        total += content.length;
        if (total > maxTotal) throw new WorkspaceError(`The inputs are larger than ${maxTotal} bytes together.`);
        const as = inputName(i.as, converted);
        await store.writeAtomic(`${rel}/inputs/${as}`, content);
        meta.inputs.push({ as, from, converted, bytes: content.length });
        ctx.log(`input ${as}${converted ? ` (converted from ${from})` : ''}: ${content.length} bytes`);
      }
      await store.writeAtomic(`${rel}.json`, `${JSON.stringify(meta, null, 2)}\n`);
    } catch (e) {
      await this.remove(jobId).catch(() => undefined);
      throw e;
    }
    return { dir: store.resolve(rel), rel, meta };
  }

  async meta(jobId: string): Promise<WorkspaceMeta | null> {
    if (!JOB_ID_RE.test(jobId)) return null;
    try {
      return JSON.parse(await this.store().readText(`${JOBS_DIR}/${jobId}.json`)) as WorkspaceMeta;
    } catch {
      return null;
    }
  }

  /** Deletes a job's workspace and metadata (after its output was moved, or by the sweep). */
  async remove(jobId: string): Promise<void> {
    if (!JOB_ID_RE.test(jobId)) throw new WorkspaceError('invalid job id');
    const store = this.store();
    await store.removeDir(`${JOBS_DIR}/${jobId}`);
    await store.removeFile(`${JOBS_DIR}/${jobId}.json`);
  }

  /** Removes workspaces older than `maxAgeMs` (kept failed jobs), except those of `active` jobs. */
  async sweep(active: ReadonlySet<string>, maxAgeMs = KEEP_FAILED_MS): Promise<string[]> {
    const store = this.store();
    if (!(await store.exists(JOBS_DIR))) return [];
    const now = (this.o.now?.() ?? new Date()).getTime();
    const ids = new Set<string>([...(await store.listDirs(JOBS_DIR)), ...(await store.listFiles(JOBS_DIR)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))]);
    const removed: string[] = [];
    for (const id of [...ids].sort()) {
      if (!JOB_ID_RE.test(id) || active.has(id)) continue;
      const times = await Promise.all([`${JOBS_DIR}/${id}`, `${JOBS_DIR}/${id}.json`].map((r) => fsp.lstat(store.resolve(r)).then((s) => s.mtimeMs, () => null)));
      const newest = Math.max(...times.map((t) => t ?? 0));
      if (now - newest < maxAgeMs) continue;
      await this.remove(id);
      removed.push(id);
    }
    return removed;
  }

  /** CLAUDE.md files in the folders above the data folder (Claude Code looks upwards from its cwd). */
  private async instructionsAbove(store: FileStore): Promise<string[]> {
    const found: string[] = [];
    let dir = path.dirname(path.resolve(store.root));
    for (;;) {
      for (const f of INSTRUCTION_FILES) {
        const p = path.join(dir, f);
        if (await fsp.lstat(p).then(() => true, () => false)) found.push(p);
      }
      const up = path.dirname(dir);
      if (up === dir) return found;
      dir = up;
    }
  }
}
