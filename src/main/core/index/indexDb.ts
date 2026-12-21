// IndexDb (C-05, design §3.8, FR-18 AC5): a disposable SQLite index over the data files.
// The files are the source of truth. The index is rebuilt when missing, corrupt, built by another
// index version or for another data folder, and kept current by an mtime+size comparison (sync).
// Only the index worker (utilityProcess) opens it, so there is a single writer.
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import path from 'node:path';
import type { DataKind, DataOf } from '../schemas';
import type { DataFileEntry } from './scanner';

/** Bump when tables change: an index built by another version is dropped and rebuilt. */
export const INDEX_VERSION = 1;

export type ReadOutcome = { state: 'ok'; data: unknown } | { state: 'invalid'; error: string } | { state: 'newer'; found: number };
export type ReadFn = (kind: DataKind, relPath: string) => Promise<ReadOutcome>;

export interface SyncSummary {
  scope: string;
  rebuilt: boolean;
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  newer: { relPath: string; found: number }[];
  ms: number;
}

export interface IndexStats {
  projects: number;
  testCases: number;
  runs: number;
  problems: number;
  lastSyncAt: string | null;
}

export interface FileProblem {
  relPath: string;
  state: 'invalid' | 'newer';
  error: string;
}

const SCHEMA = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE files(
  path TEXT PRIMARY KEY, project TEXT, kind TEXT NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ok','invalid','newer')), error TEXT, found_version INTEGER);
CREATE INDEX files_project ON files(project);
CREATE TABLE projects(slug TEXT PRIMARY KEY, name TEXT NOT NULL, platforms TEXT NOT NULL, path TEXT NOT NULL UNIQUE);
CREATE TABLE test_cases(
  project TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, module TEXT NOT NULL, priority TEXT NOT NULL,
  status TEXT NOT NULL, role TEXT, platforms TEXT NOT NULL, tags TEXT NOT NULL, requirement_refs TEXT NOT NULL,
  release_refs TEXT NOT NULL, needs_human INTEGER NOT NULL, path TEXT NOT NULL UNIQUE, PRIMARY KEY (project, id));
CREATE INDEX test_cases_module ON test_cases(project, module);
CREATE TABLE runs(
  project TEXT NOT NULL, run_id TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL, release_id TEXT, build_label TEXT,
  started_at TEXT NOT NULL, ended_at TEXT, total INTEGER NOT NULL, passed INTEGER NOT NULL, failed INTEGER NOT NULL,
  flaky INTEGER NOT NULL, blocked INTEGER NOT NULL, skipped INTEGER NOT NULL, guard_blocked INTEGER NOT NULL,
  reviewed INTEGER NOT NULL, path TEXT NOT NULL UNIQUE, PRIMARY KEY (project, run_id));
CREATE INDEX runs_started ON runs(project, started_at);
CREATE TABLE run_results(
  project TEXT NOT NULL, run_id TEXT NOT NULL, test_case_id TEXT NOT NULL, status TEXT NOT NULL, retries INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL, triage TEXT, PRIMARY KEY (project, run_id, test_case_id));
CREATE INDEX run_results_tc ON run_results(project, test_case_id);
`;

const BATCH = 200;

export class IndexDb {
  private db: Database.Database;
  /** True when this open found nothing usable and started from an empty index. */
  readonly fresh: boolean;

  constructor(readonly dbPath: string, readonly dataRoot: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const opened = IndexDb.tryOpen(dbPath, dataRoot);
    if (opened) {
      this.db = opened;
      this.fresh = false;
    } else {
      IndexDb.remove(dbPath);
      this.db = new Database(dbPath);
      this.db.pragma('journal_mode = WAL');
      this.db.exec(SCHEMA);
      this.db.pragma(`user_version = ${INDEX_VERSION}`);
      this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('dataRoot', dataRoot);
      this.fresh = true;
    }
  }

  /** The existing index if it is healthy, current and for this data folder; otherwise null. */
  private static tryOpen(dbPath: string, dataRoot: string): Database.Database | null {
    if (!fs.existsSync(dbPath)) return null;
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { fileMustExist: true });
      const ok = db.pragma('quick_check', { simple: true }) === 'ok';
      const version = db.pragma('user_version', { simple: true });
      const root = ok && version === INDEX_VERSION ? (db.prepare("SELECT value FROM meta WHERE key = 'dataRoot'").get() as { value: string } | undefined) : undefined;
      if (root?.value === dataRoot) {
        db.pragma('journal_mode = WAL');
        return db;
      }
    } catch {
      // corrupt or not a database: rebuilt below
    }
    db?.close();
    return null;
  }

  private static remove(dbPath: string): void {
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
  }

  close(): void {
    this.db.close();
  }

  /**
   * Bring the index in line with `listing` (all data files of the scope). Files whose mtime and size
   * match the index are not read again. `project` limits removal to that project's files.
   */
  async sync(listing: DataFileEntry[], read: ReadFn, project?: string): Promise<SyncSummary> {
    const started = Date.now();
    const cols = 'path, mtime_ms, size, found_version';
    const rows = (project === undefined
      ? this.db.prepare(`SELECT ${cols} FROM files`).all()
      : this.db.prepare(`SELECT ${cols} FROM files WHERE project = ?`).all(project)) as { path: string; mtime_ms: number; size: number; found_version: number | null }[];
    const known = new Map(rows.map((r) => [r.path, r]));

    const summary: SyncSummary = { scope: project ?? 'all', rebuilt: this.fresh && rows.length === 0, scanned: listing.length, added: 0, updated: 0, removed: 0, newer: [], ms: 0 };
    const changed = listing.filter((f) => {
      const k = known.get(f.relPath);
      const same = k !== undefined && k.mtime_ms === f.mtimeMs && k.size === f.size;
      // unchanged newer-format files are reported on every sync: the gate in main is per app session
      if (same && k.found_version !== null) summary.newer.push({ relPath: f.relPath, found: k.found_version });
      return !same;
    });
    const present = new Set(listing.map((f) => f.relPath));
    const gone = [...known.keys()].filter((p) => !present.has(p));

    // Reads are async (file I/O); each batch is written in one synchronous transaction.
    for (let i = 0; i < changed.length; i += BATCH) {
      const batch = changed.slice(i, i + BATCH);
      const outcomes = await Promise.all(batch.map((f) => read(f.kind, f.relPath)));
      this.db.transaction(() => {
        batch.forEach((f, j) => {
          const o = outcomes[j]!;
          this.removeRows(f.relPath);
          let state: 'ok' | 'invalid' | 'newer' = 'ok';
          let error: string | null = null;
          let found: number | null = null;
          if (o.state === 'ok') {
            const problem = this.insertRows(f, o.data);
            if (problem) [state, error] = ['invalid', problem];
          } else if (o.state === 'invalid') [state, error] = ['invalid', o.error];
          else {
            [state, error, found] = ['newer', `saved by a newer QA Workbench (data format ${o.found})`, o.found];
            summary.newer.push({ relPath: f.relPath, found: o.found });
          }
          this.db
            .prepare('INSERT OR REPLACE INTO files(path, project, kind, mtime_ms, size, state, error, found_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(f.relPath, f.project, f.kind, f.mtimeMs, f.size, state, error, found);
          if (known.has(f.relPath)) summary.updated++;
          else summary.added++;
        });
      })();
    }
    this.db.transaction(() => {
      for (const p of gone) {
        this.removeRows(p);
        this.db.prepare('DELETE FROM files WHERE path = ?').run(p);
        summary.removed++;
      }
      this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('lastSyncAt', ?)").run(new Date().toISOString());
    })();
    summary.ms = Date.now() - started;
    return summary;
  }

  private removeRows(relPath: string): void {
    const run = this.db.prepare('SELECT project, run_id FROM runs WHERE path = ?').get(relPath) as { project: string; run_id: string } | undefined;
    if (run) this.db.prepare('DELETE FROM run_results WHERE project = ? AND run_id = ?').run(run.project, run.run_id);
    for (const t of ['projects', 'test_cases', 'runs']) this.db.prepare(`DELETE FROM ${t} WHERE path = ?`).run(relPath);
  }

  /** Index rows for a valid file. Returns a problem when the file contradicts its location. */
  private insertRows(f: DataFileEntry, data: unknown): string | null {
    const j = JSON.stringify;
    if (f.kind === 'app') {
      const a = data as DataOf<'app'>;
      if (a.slug !== f.project) return `slug "${a.slug}" does not match the folder name "${f.project}"`;
      this.db.prepare('INSERT INTO projects(slug, name, platforms, path) VALUES (?, ?, ?, ?)').run(a.slug, a.name, j(a.platforms), f.relPath);
    } else if (f.kind === 'testCase') {
      const t = data as DataOf<'testCase'>;
      if (`${t.id}.yaml` !== path.posix.basename(f.relPath)) return `id "${t.id}" does not match the file name`;
      const dup = this.db.prepare('SELECT path FROM test_cases WHERE project = ? AND id = ?').get(f.project, t.id) as { path: string } | undefined;
      if (dup) return `duplicate test case id "${t.id}" (also in ${dup.path})`;
      this.db
        .prepare('INSERT INTO test_cases VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(f.project, t.id, t.title, t.module, t.priority, t.status, t.role ?? null, j(t.platforms), j(t.tags ?? []), j(t.requirementRefs ?? []), j(t.releaseRefs ?? []), t.needsHuman ? 1 : 0, f.relPath);
    } else if (f.kind === 'run') {
      const r = data as DataOf<'run'>;
      if (r.project !== f.project) return `project "${r.project}" does not match the folder "${f.project}"`;
      if (r.runId !== path.posix.basename(path.posix.dirname(f.relPath))) return `runId "${r.runId}" does not match the folder name`;
      const count = (s: string) => r.results.filter((x) => x.status === s).length;
      this.db
        .prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(r.project, r.runId, r.status, r.mode, r.releaseId ?? null, r.buildLabel ?? null, r.startedAt, r.endedAt ?? null, r.results.length,
          count('passed'), count('failed'), count('flaky'), count('blocked'), count('skipped'), r.guard.blocked.length, r.reviewed ? 1 : 0, f.relPath);
      const ins = this.db.prepare('INSERT OR REPLACE INTO run_results VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const x of r.results) ins.run(r.project, r.runId, x.testCaseId, x.status, x.retries, x.durationMs, x.triage ?? null);
    }
    // Other kinds are tracked in `files` only (validity, newer format); feature tasks add their tables.
    return null;
  }

  stats(): IndexStats {
    const n = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    const last = this.db.prepare("SELECT value FROM meta WHERE key = 'lastSyncAt'").get() as { value: string } | undefined;
    return {
      projects: n('SELECT count(*) AS n FROM projects'),
      testCases: n('SELECT count(*) AS n FROM test_cases'),
      runs: n('SELECT count(*) AS n FROM runs'),
      problems: n("SELECT count(*) AS n FROM files WHERE state <> 'ok'"),
      lastSyncAt: last?.value ?? null,
    };
  }

  problems(limit = 100): FileProblem[] {
    return (this.db.prepare("SELECT path, state, error FROM files WHERE state <> 'ok' ORDER BY path LIMIT ?").all(limit) as { path: string; state: 'invalid' | 'newer'; error: string }[]).map((r) => ({ relPath: r.path, state: r.state, error: r.error }));
  }

  projects(): { slug: string; name: string; platforms: string[] }[] {
    return (this.db.prepare('SELECT slug, name, platforms FROM projects ORDER BY name').all() as { slug: string; name: string; platforms: string }[]).map((r) => ({ ...r, platforms: JSON.parse(r.platforms) as string[] }));
  }

  testCases(project: string): { id: string; title: string; module: string; priority: string; status: string; tags: string[]; requirementRefs: string[] }[] {
    const rows = this.db.prepare('SELECT id, title, module, priority, status, tags, requirement_refs FROM test_cases WHERE project = ? ORDER BY id').all(project) as { id: string; title: string; module: string; priority: string; status: string; tags: string; requirement_refs: string }[];
    return rows.map(({ tags, requirement_refs, ...r }) => ({ ...r, tags: JSON.parse(tags) as string[], requirementRefs: JSON.parse(requirement_refs) as string[] }));
  }

  runs(project: string, limit = 50): { runId: string; status: string; startedAt: string; total: number; passed: number; failed: number; flaky: number }[] {
    return this.db
      .prepare('SELECT run_id AS runId, status, started_at AS startedAt, total, passed, failed, flaky FROM runs WHERE project = ? ORDER BY started_at DESC LIMIT ?')
      .all(project, limit) as { runId: string; status: string; startedAt: string; total: number; passed: number; failed: number; flaky: number }[];
  }
}
