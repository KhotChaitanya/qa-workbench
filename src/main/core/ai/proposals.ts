// AI output -> proposal (F2-02b, design §2 flow 2 step 7, §3.1 end gates 2 and 4, FRS §3.4, §22).
// - collectOut reads <workspace>/out/ (the only folder the agent may write): regular files only, plain
//   names (no hidden files, no Windows reserved names, at most 4 levels), limited count and size. A
//   link or anything that is not a plain file or folder fails the job instead of being skipped.
// - publish writes apps/<slug>/proposals/<type>/<id>/ (the files plus proposal.json, status
//   pending-approval, contentHash over every file) into a hidden temporary folder first and renames it
//   into place, so a proposal is either complete or absent. proposal.json is validated by FileStore.
import { createHash, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import type { FileStore } from '../fileStore';
import type { DataOf, PROPOSAL_TYPES } from '../schemas';

export type ProposalType = (typeof PROPOSAL_TYPES)[number];

export interface OutFile {
  /** Relative to out/, with / separators. */
  path: string;
  bytes: Buffer;
}

export interface OutLimits {
  maxFiles?: number;
  maxBytes?: number;
}

export class OutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutputError';
  }
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,99}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
/** Folder levels collectOut accepts under out/. */
export const MAX_OUT_DEPTH = 4;
export const PROPOSAL_FILE = 'proposal.json';

/** True for a name collectOut accepts: plain characters, no trailing dot or space, not a Windows reserved name. */
export function isPlainOutName(name: string): boolean {
  return NAME_RE.test(name) && !name.endsWith('.') && !name.endsWith(' ') && !WINDOWS_RESERVED.test(name);
}

function checkName(rel: string, name: string): void {
  if (!isPlainOutName(name)) throw new OutputError(`out/${rel} is not a plain file name.`);
}

/** sha256 over the sorted list of [path, sha256(bytes)]: the hash shown to the approver (FRS §3.6). */
export function contentHash(files: readonly OutFile[]): string {
  const list = files.map((f) => [f.path, createHash('sha256').update(f.bytes).digest('hex')]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(list)).digest('hex');
}

export class Proposals {
  constructor(
    private readonly store: () => FileStore,
    private readonly o: { now?: () => Date; newId?: () => string } = {},
  ) {}

  /** Every file under <jobRel>/out/, checked. */
  async collectOut(jobRel: string, limits: OutLimits = {}): Promise<OutFile[]> {
    const store = this.store();
    const maxFiles = limits.maxFiles ?? 200;
    const maxBytes = limits.maxBytes ?? 50 * 1024 * 1024;
    const files: OutFile[] = [];
    const seen = new Set<string>();
    let total = 0;
    const walk = async (rel: string, depth: number): Promise<void> => {
      const base = `${jobRel}/out${rel ? `/${rel}` : ''}`;
      // A linked folder (out/ itself included) is refused, never followed.
      const st = await fsp.lstat(store.resolve(base)).catch(() => null);
      if (!st?.isDirectory()) throw new OutputError(`${rel ? `out/${rel}` : 'out/'} is missing or is not a plain folder.`);
      const ents = await fsp.readdir(store.resolve(base), { withFileTypes: true });
      for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        checkName(p, e.name);
        const key = p.toLowerCase();
        if (seen.has(key)) throw new OutputError(`out/${p} differs from another output name only in case.`);
        seen.add(key);
        if (e.isDirectory()) {
          if (depth >= MAX_OUT_DEPTH) throw new OutputError(`out/${p} is nested more than ${MAX_OUT_DEPTH} levels deep.`);
          await walk(p, depth + 1);
        } else if (e.isFile()) {
          if (!rel && e.name.toLowerCase() === PROPOSAL_FILE) throw new OutputError(`out/${PROPOSAL_FILE} is reserved for the app.`);
          if (files.length >= maxFiles) throw new OutputError(`The output has more than ${maxFiles} files.`);
          const bytes = await store.readBytes(`${base}/${e.name}`, maxBytes);
          total += bytes.length;
          if (total > maxBytes) throw new OutputError(`The output is larger than ${maxBytes} bytes.`);
          files.push({ path: p, bytes });
        } else throw new OutputError(`out/${p} is not a plain file or folder (links are not accepted).`);
      }
    };
    await walk('', 1);
    return files;
  }

  /** Removes temporary proposal folders left by a crash between writing and renaming (startup, no jobs). */
  async sweepTemp(): Promise<string[]> {
    const store = this.store();
    const removed: string[] = [];
    for (const slug of await store.listDirs('apps')) {
      let types: string[];
      try {
        types = await store.listDirs(store.projectPath(slug, 'proposals'));
      } catch {
        continue; // not a project folder name
      }
      for (const type of types) {
        const dir = store.projectPath(slug, 'proposals', type);
        for (const d of await store.listDirs(dir)) {
          if (!d.startsWith('.tmp-')) continue;
          await store.removeDir(`${dir}/${d}`);
          removed.push(`${dir}/${d}`);
        }
      }
    }
    return removed;
  }

  /**
   * Proposals of one type in a project, oldest first. A folder whose proposal.json is missing, invalid or
   * names another id or type is left out (temporary .tmp- folders fail the id check); the review (F2-03b) reports such folders.
   */
  async list(slug: string, type: ProposalType): Promise<DataOf<'proposal'>[]> {
    const store = this.store();
    const dir = store.projectPath(slug, 'proposals', type);
    const out: DataOf<'proposal'>[] = [];
    for (const id of await store.listDirs(dir)) {
      const p = await store.readData('proposal', `${dir}/${id}/${PROPOSAL_FILE}`).catch(() => null);
      if (p && p.id === id && p.type === type) out.push(p);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /** Writes the proposal folder atomically; returns its id, folder (data-root relative) and hash. */
  async publish(req: { slug: string; type: ProposalType; jobId: string; inputs: string[]; files: readonly OutFile[] }): Promise<{ id: string; rel: string; contentHash: string }> {
    if (req.files.length === 0) throw new OutputError('A proposal needs at least one file.');
    const store = this.store();
    const id = this.o.newId?.() ?? randomUUID();
    const dir = store.projectPath(req.slug, 'proposals', req.type);
    const tmp = `${dir}/.tmp-${id}`;
    const rel = `${dir}/${id}`;
    const hash = contentHash(req.files);
    try {
      for (const f of req.files) await store.writeAtomic(`${tmp}/${f.path}`, f.bytes);
      await store.writeData('proposal', `${tmp}/${PROPOSAL_FILE}`, {
        schemaVersion: 1,
        id,
        type: req.type,
        jobId: req.jobId,
        createdAt: (this.o.now?.() ?? new Date()).toISOString(),
        inputs: req.inputs,
        files: req.files.map((f) => f.path),
        contentHash: hash,
        status: 'pending-approval',
      });
      await store.renameDir(tmp, rel);
    } catch (e) {
      await store.removeDir(tmp).catch(() => undefined);
      throw e;
    }
    return { id, rel, contentHash: hash };
  }
}
