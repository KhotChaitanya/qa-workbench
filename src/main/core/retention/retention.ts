// Evidence retention (C-13, FRS §23, design §3.8): per project, traces and videos are kept for the
// newest N runs (workbench preference `retentionRuns`, default 50) and for every run with a filed bug;
// older runs lose only those heavy files. Run records (run.json), screenshots, logs and guard.log stay.
// - A run is touched only if its run.json is valid and names this project and run id; anything else is
//   left alone and reported. Runs still marked `running` are never touched.
// - Only regular files with a heavy-evidence extension are deleted. Symlinks are never followed or
//   deleted, folders are walked to a bounded depth, and every folder is checked (realpath) to be
//   inside the data folder before anything in it is removed.
// - run.json is not rewritten: its evidence list may name a file retention removed, and the Results
//   view shows that as "removed by retention" (F2).
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import type { FileStore } from '../fileStore';
import { isValidSlug } from '../../security/policy';

/** Playwright traces (.zip) and videos. */
export const HEAVY_EVIDENCE = new Set(['.zip', '.webm', '.mp4']);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_DEPTH = 6;

export interface RetentionReport {
  project: string;
  runs: number;
  /** Runs whose heavy files are kept (newest N, filed bug, still running). */
  kept: number;
  /** Runs that had at least one file removed in this pass. */
  pruned: number;
  filesDeleted: number;
  bytesFreed: number;
  skipped: { runId: string; reason: string }[];
}

type Fs = Pick<typeof nodeFs, 'readdir' | 'lstat' | 'realpath' | 'unlink'>;

export interface RetentionOptions {
  fs?: Fs;
}

interface RunInfo {
  id: string;
  startedAt: number;
  protect: boolean;
}

export class RetentionService {
  private readonly fs: Fs;

  constructor(
    private readonly store: () => FileStore,
    o: RetentionOptions = {},
  ) {
    this.fs = o.fs ?? nodeFs;
  }

  /** Every project folder under runs/. */
  async pruneAll(keep: number, signal?: AbortSignal): Promise<RetentionReport[]> {
    const out: RetentionReport[] = [];
    for (const slug of await this.dirs('runs')) {
      if (signal?.aborted) break;
      if (isValidSlug(slug)) out.push(await this.pruneProject(slug, keep, signal));
    }
    return out;
  }

  async pruneProject(slug: string, keep: number, signal?: AbortSignal): Promise<RetentionReport> {
    if (!isValidSlug(slug)) throw new Error(`invalid project slug: ${slug}`);
    if (!Number.isInteger(keep) || keep < 1) throw new Error('keep must be a positive integer');
    const store = this.store();
    const report: RetentionReport = { project: slug, runs: 0, kept: 0, pruned: 0, filesDeleted: 0, bytesFreed: 0, skipped: [] };
    const runs: RunInfo[] = [];
    for (const id of await this.dirs(`runs/${slug}`)) {
      if (!SAFE_ID.test(id)) {
        report.skipped.push({ runId: id, reason: 'not a run folder name' });
        continue;
      }
      try {
        const rec = await store.readData('run', `runs/${slug}/${id}/run.json`);
        if (rec.runId !== id || rec.project !== slug) throw new Error('run.json names another run');
        const startedAt = Date.parse(rec.startedAt);
        if (Number.isNaN(startedAt)) throw new Error('invalid startedAt');
        runs.push({ id, startedAt, protect: rec.status === 'running' || rec.results.some((r) => !!r.bugRef) });
      } catch (e) {
        report.skipped.push({ runId: id, reason: e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : 'unreadable run.json' });
      }
    }
    report.runs = runs.length;
    runs.sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : -1));
    const root = await this.fs.realpath(store.root);
    for (const [i, run] of runs.entries()) {
      if (i < keep || run.protect) {
        report.kept++;
        continue;
      }
      if (signal?.aborted) break;
      const before = report.filesDeleted;
      await this.removeHeavy(root, store.resolve(`runs/${slug}/${run.id}`), 0, report);
      if (report.filesDeleted > before) report.pruned++;
    }
    return report;
  }

  private async removeHeavy(root: string, dir: string, depth: number, report: RetentionReport): Promise<void> {
    if (depth > MAX_DEPTH) return;
    const real = await this.fs.realpath(dir);
    if (!isInside(root, real)) return; // a folder that resolves outside the data folder is never touched
    let entries: import('node:fs').Dirent[];
    try {
      entries = await this.fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      const st = await this.fs.lstat(p).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) await this.removeHeavy(root, p, depth + 1, report);
      else if (st.isFile() && HEAVY_EVIDENCE.has(path.extname(ent.name).toLowerCase())) {
        try {
          await this.fs.unlink(p);
          report.filesDeleted++;
          report.bytesFreed += st.size;
        } catch {
          // locked (Windows) or already gone: tried again on the next pass
        }
      }
    }
  }

  private async dirs(relPath: string): Promise<string[]> {
    let abs: string;
    try {
      abs = this.store().resolve(relPath);
    } catch {
      return [];
    }
    try {
      const ents = await this.fs.readdir(abs, { withFileTypes: true });
      // Real folders only: a symlinked run or project folder is never followed.
      return ents.filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  }
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
