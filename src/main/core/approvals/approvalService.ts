// ApprovalService (C-08b, design §2 flow 3 and §3.4): an approval writes several files (script, test
// case status, proposal status) all-or-nothing, even across a crash.
//   1. Inside the project queue: hash check of every target (and the caller's own check).
//   2. Every target is written to .approvals/<id>/staged/<n>.
//   3. Journal .approvals/<id>.json = pending (files[{staged, to, sha256}]).
//   4. Each file is placed with temp + rename.
//   5. Journal = applied; staged/ deleted; index updated.
// Replay (startup): pending journals are finished (targets that already have the right sha256 are
// skipped); staged folders without a journal (crash before step 3: nothing was decided) are deleted.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { FileStore } from '../fileStore';
import type { DataOf } from '../schemas';
import { ConflictError, currentHash, hashText, projectRelPath, validateText, type ProjectQueue } from './projectQueue';
import { isValidSlug } from '../../security/policy';

/**
 * Folders an approval may write [inferred]: wider than the editor's, never source/, .approvals/, app.yaml,
 * accounts.yaml. Release review (F2-03b): the approved delta.yaml / test-impact.md of a release folder
 * (also while it is incoming) and the release manifest (its `review` field).
 */
export const APPROVAL_TARGETS = [
  /^test-cases\/[^/]+\.yaml$/,
  /^tests\/.+/,
  /^knowledge\/.+/,
  /^proposals\/.+/,
  /^release-notes\/(?:_incoming\/)?(?!_incoming\/)[^/]+\/(?:delta\.yaml|test-impact\.md)$/,
  /^release-notes\/manifest\.yaml$/,
];

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Thrown by a request's `files` builder to refuse the approval with a message (no conflict). */
export class ApprovalRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalRefused';
  }
}

export interface ApprovalFileInput {
  /** Relative to the project folder. */
  to: string;
  text: string;
  /** Hash of the target the QA reviewed; null when the file is new. */
  expectedHash: string | null;
}

export interface ApprovalRequest {
  approvalId: string;
  itemType: DataOf<'approval'>['itemType'];
  itemId: string;
  /** Hash of the reviewed item (proposal), recorded in the journal. */
  contentHash: string;
  decision: 'approved' | 'rejected';
  by: string;
  note?: string;
  /**
   * The files to place, or a builder that runs INSIDE the project queue, so files derived from current
   * data (manifest, other proposals' status) are read right before the write. The builder may throw
   * ConflictError (reported as a conflict) or ApprovalRefused (reported as an error).
   */
  files: ApprovalFileInput[] | (() => Promise<ApprovalFileInput[]>);
  /** Extra check inside the queue (e.g. the proposal's own hash); throw ConflictError to refuse. */
  verify?: () => Promise<void>;
}

export type ApplyResult =
  | { ok: true }
  | { ok: false; conflict: { to: string; expected: string | null; actual: string | null } }
  | { ok: false; errors: string[] };

export interface ReplayResult {
  completed: string[];
  cleaned: string[];
  /** Pending approvals that could not be finished (staged file missing or damaged): left pending. */
  broken: { approvalId: string; reason: string }[];
}

export interface ApprovalHooks {
  /** Test seam for the crash tests: runs after staging, after each move and after the journal is applied. */
  afterStep?: (step: 'staged' | `moved:${number}` | 'applied') => Promise<void>;
}

export class ApprovalService {
  constructor(
    private readonly queue: ProjectQueue,
    private readonly store: () => FileStore,
    private readonly onApplied: (project: string) => void = () => undefined,
    private readonly hooks: ApprovalHooks = {},
  ) {}

  apply(project: string, req: ApprovalRequest): Promise<ApplyResult> {
    return this.queue.run(project, async () => {
      if (!ID_RE.test(req.approvalId)) return { ok: false, errors: ['invalid approval id'] };
      const store = this.store();
      const base = `apps/${project}/.approvals`;
      const journalPath = `${base}/${req.approvalId}.json`;
      if ((await currentHash(store, journalPath)) !== null) return { ok: false, errors: [`approval ${req.approvalId} was already recorded`] };

      // 1. checks, inside the queue
      let files: ApprovalFileInput[];
      try {
        files = typeof req.files === 'function' ? await req.files() : req.files;
      } catch (e) {
        if (e instanceof ConflictError) return { ok: false, conflict: { to: e.relPath, expected: e.expected, actual: e.actual } };
        if (e instanceof ApprovalRefused) return { ok: false, errors: [e.message] };
        throw e;
      }
      const targets: { rel: string; full: string; text: string; sha: string }[] = [];
      const errors: string[] = [];
      for (const f of files) {
        let full: string;
        try {
          full = projectRelPath(project, f.to, APPROVAL_TARGETS);
        } catch (e) {
          errors.push((e as Error).message);
          continue;
        }
        for (const p of validateText(full, f.text)) errors.push(`${f.to}: ${p}`);
        targets.push({ rel: full.slice(`apps/${project}/`.length), full, text: f.text, sha: hashText(f.text) });
      }
      if (new Set(targets.map((t) => t.full)).size !== targets.length) errors.push('the same file is listed twice');
      if (errors.length) return { ok: false, errors };
      try {
        await req.verify?.();
        for (const [i, t] of targets.entries()) {
          const actual = await currentHash(store, t.full);
          if (actual !== files[i]!.expectedHash) throw new ConflictError(t.rel, files[i]!.expectedHash, actual);
        }
      } catch (e) {
        if (e instanceof ConflictError) return { ok: false, conflict: { to: e.relPath, expected: e.expected, actual: e.actual } };
        throw e;
      }

      // 2. staged copies
      for (const [i, t] of targets.entries()) await store.writeAtomic(`${base}/${req.approvalId}/staged/${i}`, t.text);
      await this.hooks.afterStep?.('staged');

      // 3. journal: pending
      const journal: DataOf<'approval'> = {
        schemaVersion: 1,
        approvalId: req.approvalId,
        itemType: req.itemType,
        itemId: req.itemId,
        contentHash: req.contentHash,
        decision: req.decision,
        by: req.by,
        at: new Date().toISOString(),
        note: req.note ?? '',
        files: targets.map((t, i) => ({ staged: `staged/${i}`, to: t.rel, sha256: t.sha })),
        state: 'pending',
      };
      await store.writeData('approval', journalPath, journal);

      // 4.-5. place the files, mark applied, clean up
      await this.finish(store, project, journal);
      this.onApplied(project);
      return { ok: true };
    });
  }

  /** Finish or clean up what a crash left in one project's .approvals/. */
  replay(project: string): Promise<ReplayResult> {
    return this.queue.run(project, async () => {
      const result: ReplayResult = { completed: [], cleaned: [], broken: [] };
      const store = this.store();
      const base = `apps/${project}/.approvals`;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(path.join(store.root, base), { withFileTypes: true });
      } catch {
        return result;
      }
      const journals = new Map<string, DataOf<'approval'> | null>();
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.json')) continue;
        const id = e.name.slice(0, -5);
        journals.set(id, await store.readData('approval', `${base}/${e.name}`).catch(() => null));
      }
      for (const [id, j] of journals) {
        if (!j) {
          result.broken.push({ approvalId: id, reason: 'the journal file is damaged; its staged files are kept' });
          continue;
        }
        if (j.state !== 'pending') continue;
        try {
          await this.finish(store, project, j);
          result.completed.push(id);
        } catch (e) {
          result.broken.push({ approvalId: id, reason: (e as Error).message });
        }
      }
      // staged folders of applied approvals, or with no journal at all (crash before the decision was recorded)
      for (const e of entries) {
        if (!e.isDirectory() || !ID_RE.test(e.name)) continue;
        const j = journals.get(e.name);
        if (j === null || j?.state === 'pending') continue; // damaged or unfinished: keep its staged files
        await fs.rm(path.join(store.root, base, e.name), { recursive: true, force: true });
        result.cleaned.push(e.name);
      }
      if (result.completed.length) this.onApplied(project);
      return result;
    });
  }

  /** Replay every project of the data folder (startup). */
  async replayAll(): Promise<Record<string, ReplayResult>> {
    const store = this.store();
    const out: Record<string, ReplayResult> = {};
    let slugs: string[];
    try {
      slugs = (await fs.readdir(path.join(store.root, 'apps'), { withFileTypes: true })).filter((d) => d.isDirectory() && isValidSlug(d.name)).map((d) => d.name);
    } catch {
      return out;
    }
    for (const s of slugs) {
      const r = await this.replay(s);
      if (r.completed.length || r.cleaned.length || r.broken.length) out[s] = r;
    }
    return out;
  }

  private async finish(store: FileStore, project: string, j: DataOf<'approval'>): Promise<void> {
    const base = `apps/${project}/.approvals`;
    for (const [i, f] of j.files.entries()) {
      const full = projectRelPath(project, f.to, APPROVAL_TARGETS); // a tampered journal cannot redirect a write
      if ((await currentHash(store, full)) === f.sha256) continue; // already placed before the crash
      const text = await store.readText(`${base}/${j.approvalId}/${f.staged}`);
      if (hashText(text) !== f.sha256) throw new Error(`staged copy of ${f.to} is damaged`);
      await store.writeAtomic(full, text);
      await this.hooks.afterStep?.(`moved:${i}`);
    }
    await store.writeData('approval', `${base}/${j.approvalId}.json`, { ...j, state: 'applied' });
    await this.hooks.afterStep?.('applied');
    await fs.rm(path.join(store.root, base, j.approvalId), { recursive: true, force: true });
  }
}
