// Source sync (F1-05a, FRS FR-04 US-SS-01 AC1, AC4–AC6; design §2 flow 9): `apps/<slug>/source/` is a
// read-only copy of the application's repository, pulled on request as a job.
// - The job takes the project lock shared with AI jobs (FRS §3.3), so a pull never runs during an AI job.
// - First pull: clone of the configured branch into a temporary folder that is renamed to `source/`
//   only when complete. Later pulls: fetch of that branch, then fast-forward only. Re-clone (asked for
//   explicitly, after confirmation) clones anew and swaps the folders; only `source/` is replaced.
// - The pull stops, and changes nothing, when: `source/` is not a checkout of the configured repository
//   and branch, it has local changes or local commits, or the history was rewritten (no fast-forward).
//   Those cases suggest Re-clone. Sign-in failures stop with "Git sign-in needed"; there is no retry.
// - Git only reads from the remote: clone, fetch, merge --ff-only, plus read-only queries. Nothing is
//   committed or pushed. Repository hooks and fsmonitor are disabled for every command; git runs with
//   no terminal and GIT_TERMINAL_PROMPT=0, so it can never wait for a password. Credentials come from the
//   user's own git setup (credential helper or SSH key); a URL with credentials in it is refused (AC2).
// - Recorded (AC4): app.yaml `source.lastCommit` and `knowledge/source-sync.yaml` (last 20 pulls with the
//   commits and changed files), the input of the Knowledge impact job (AC6, F3).
// - Sparse checkout (F1-05b, AC3a): secret files (workbench.yaml `sourceExcludes`, editable in Settings) and
//   agent configuration (.claude/, CLAUDE.md, CLAUDE.local.md, .mcp.json; always) are never written to
//   source/. The patterns are applied before every checkout or fast-forward; afterwards the index is checked
//   against the same patterns, and the change list leaves excluded paths out.
// - Read-only (F1-05c, AC3): after every pull, re-clone and stop, every file in source/ (not .git) is
//   read-only; only this job makes them writable, for the duration of the update. `baseline()` and
//   `compareBaselines()` let an AI job prove it left source/ unchanged (design §3.1 end gate 3).
import { createHash, randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FileStore } from '../fileStore';
import type { ProjectQueue } from '../approvals/projectQueue';
import { JobError, projectLock, type JobContext, type JobDefinition, type JobInfo, type JobRunner } from '../jobs/jobRunner';
import { runProcess, TIMEOUTS } from '../jobs/runProcess';
import type { DataOf } from '../schemas';
import { removeTree, setTreeReadOnly, writableFiles } from './readOnly';
import { assertUnchanged, currentHash } from '../approvals/projectQueue';
import { DEFAULT_EXCLUDES, effectiveExcludes, excludeListProblems, excludeMatcher, FIXED_EXCLUDES, sparseLines } from '../../../shared/sourceExcludes';

export const SOURCE_SYNC_JOB = 'source.sync';
const KEEP_SYNCS = 20;
const KEEP_CHANGES = 5000;
const WORKBENCH = 'workbench.yaml';
/** `sparse-checkout set --no-cone` needs git 2.35. */
const MIN_GIT: [number, number] = [2, 35];

/** "git version 2.50.1 (Apple Git-155)" -> [2, 50]; null when not recognised. */
export function gitVersion(line: string): [number, number] | null {
  const m = /git version (\d+)\.(\d+)/.exec(line);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export type SyncRecord = DataOf<'sourceSync'>['syncs'][number];
export type ChangeStatus = SyncRecord['changes'][number]['status'];
export interface SyncParams {
  reclone: boolean;
}
export interface SyncResult {
  kind: SyncRecord['kind'];
  from: string | null;
  to: string;
  changeCount: number;
  upToDate: boolean;
}

/** A stop that Re-clone can fix (not a checkout of this repo/branch, local changes, rewritten history). */
export class SyncStop extends JobError {
  readonly reclone = true;
}

export class SourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceError';
  }
}

const POSIX_KEEP = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_CTYPE', 'TMPDIR', 'TZ', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_SSH', 'GIT_SSH_COMMAND'];
const WIN_KEEP = ['USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'GIT_CONFIG_GLOBAL', 'GIT_SSH', 'GIT_SSH_COMMAND'];
const PROXY = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'];

/**
 * Environment for git: the user's PATH (git, its credential helpers and ssh), home and config locations,
 * the SSH agent and proxies; nothing else of the app's environment. English messages (LC_MESSAGES=C),
 * so failures can be recognised; never a terminal prompt.
 */
export function gitEnv(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const win = platform === 'win32';
  const env: Record<string, string> = {};
  const get = (k: string) => (win ? Object.entries(base).find(([x]) => x.toLowerCase() === k.toLowerCase())?.[1] : base[k]);
  for (const k of [...(win ? WIN_KEEP : POSIX_KEEP), ...PROXY]) {
    const v = get(k);
    if (v) env[k] = v;
  }
  const userPath = get('PATH') ?? '';
  if (win) env.Path = userPath;
  else {
    // A Finder-started app gets a minimal PATH; add the usual git locations after the user's own.
    const extra = platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : ['/usr/local/bin'];
    env.PATH = [...userPath.split(':').filter(Boolean), ...extra, '/usr/bin', '/bin'].filter((p, i, a) => a.indexOf(p) === i).join(':');
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  env.LC_MESSAGES = 'C';
  env.LANGUAGE = 'C';
  return env;
}

/** -c options for every git command: no repository hooks, no fsmonitor, paths unquoted. */
export function gitSafety(): string[] {
  return ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
}

/** A repository URL with credentials in it ("https://user:token@host/...") is refused (FR-04 AC2). */
export function checkRepoUrl(url: string): void {
  const m = /^https:\/\/([^/?#]*)@/.exec(url);
  if (m) throw new SourceError('The repository URL contains a user name or password. Remove it and sign in with your git credential helper instead.');
}

/** Undoes git's C-style quoting of a path ("a\tb" with quotes), used for names with special characters. */
export function unquoteGitPath(p: string): string {
  if (!(p.startsWith('"') && p.endsWith('"') && p.length >= 2)) return p;
  const bytes: number[] = [];
  const s = p.slice(1, -1);
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = s[i + 1] ?? '';
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(s.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(esc[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const STATUS: Record<string, ChangeStatus> = { A: 'added', M: 'modified', D: 'deleted', T: 'type-changed' };

/** `git diff --name-status --no-renames` lines -> changes. */
export function parseNameStatus(lines: string[]): { status: ChangeStatus; path: string }[] {
  const out: { status: ChangeStatus; path: string }[] = [];
  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const status = STATUS[line[0] as string];
    if (status) out.push({ status, path: unquoteGitPath(line.slice(tab + 1)) });
  }
  return out;
}

/** Readable message for a failed remote operation; null when git's output is not recognised. */
export function remoteFailure(stderr: string[], url: string, branch: string): string | null {
  const t = stderr.join('\n');
  if (/Remote branch .* not found|couldn't find remote ref/i.test(t)) return `The branch "${branch}" does not exist in ${url}.`;
  if (/Repository not found|does not appear to be a git repository|not found$/im.test(t)) return `Repository not found, or you have no access: ${url}. Check the URL, or sign in with your git tool.`;
  if (/Authentication failed|could not read (Username|Password)|terminal prompts disabled|Permission denied \(publickey|Host key verification failed|HTTP Basic: Access denied|403/i.test(t)) {
    return `Git sign-in needed for ${url}. Sign in with your usual git tool (credential helper or SSH key), then pull again.`;
  }
  if (/Could not resolve host|Connection refused|Connection timed out|Network is unreachable|unable to access/i.test(t)) return `Cannot reach ${url}. Check the network or VPN, then pull again.`;
  return null;
}

interface Exec {
  code: number | null;
  out: string[];
  err: string[];
}

type Change = { status: ChangeStatus; path: string };

/** State of source/ that an AI job must not change (design §3.1 end gate 3). */
export interface SourceBaseline {
  present: boolean;
  head: string | null;
  /** sha256 of the full `git status --porcelain --ignored` output. */
  statusHash: string;
  /** Its first lines, for the message. */
  status: string[];
  /** Files that are writable (none after a pull). */
  writable: string[];
}
const KEEP_BASELINE_LINES = 200;

/** What differs between the baseline before an AI job and after it; empty when source/ is unchanged. */
export function compareBaselines(before: SourceBaseline, after: SourceBaseline): string[] {
  const out: string[] = [];
  const few = (l: string[]) => l.slice(0, 5).join(', ') + (l.length > 5 ? ', …' : '');
  if (before.present !== after.present) out.push(after.present ? 'source/ was created' : 'source/ was removed');
  if (before.head !== after.head) out.push(`source/ HEAD moved from ${before.head?.slice(0, 12) ?? 'none'} to ${after.head?.slice(0, 12) ?? 'none'}`);
  if (before.statusHash !== after.statusHash) {
    const added = after.status.filter((l) => !before.status.includes(l));
    const gone = before.status.filter((l) => !after.status.includes(l));
    out.push(`source/ files changed${added.length ? `: now ${few(added)}` : ''}${gone.length ? `${added.length ? '; ' : ': '}no longer ${few(gone)}` : ''}`);
  }
  const newlyWritable = after.writable.filter((f) => !before.writable.includes(f));
  if (newlyWritable.length) out.push(`source/ files are writable: ${few(newlyWritable)}`);
  return out;
}
type Git = (a: string[], cwd: string) => Promise<Exec>;
type Must = (a: string[], cwd: string, what: string) => Promise<string[]>;

export class SourceSync {
  private excludesTail: Promise<unknown> = Promise.resolve();
  /** Re-clone suggestion of the last failed pull per project (job id -> message). */
  private readonly stops = new Map<string, { jobId: string; message: string }>();
  private readonly fs: Pick<typeof nodeFs, 'lstat' | 'realpath'>;

  constructor(
    private readonly store: () => FileStore,
    private readonly jobs: JobRunner,
    private readonly queue: ProjectQueue,
    private readonly onChanged: (slug: string) => void = () => undefined,
    private readonly o: { env?: NodeJS.ProcessEnv; git?: string; now?: () => Date; platform?: NodeJS.Platform } = {},
  ) {
    this.fs = nodeFs;
  }

  /** The job definition, registered once under SOURCE_SYNC_JOB. */
  job(): JobDefinition<SyncParams, SyncResult> {
    return {
      locks: (project) => [projectLock(project ?? '')],
      writesData: true,
      run: async (ctx) => {
        const slug = ctx.project ?? '';
        this.stops.delete(slug);
        try {
          return await this.run(ctx, slug);
        } catch (e) {
          if (e instanceof SyncStop) this.stops.set(slug, { jobId: ctx.jobId, message: e.message });
          throw e;
        }
      },
    };
  }

  /** Starts a pull (or returns the one already queued or running for this project). */
  async start(slug: string, reclone: boolean): Promise<string> {
    const app = await this.app(this.store(), slug);
    if (!app.source) throw new SourceError('No source repository is configured. Add the repository URL and branch in the project settings.');
    checkRepoUrl(app.source.repoUrl);
    const active = this.latestJob(slug);
    if (active && (active.status === 'queued' || active.status === 'running')) return active.id;
    return this.jobs.submit(SOURCE_SYNC_JOB, slug, { reclone } satisfies SyncParams);
  }

  /** Configuration, what is on disk, the last pull and the latest pull job (FR-04 AC4). */
  async status(slug: string) {
    const store = this.store();
    const app = await this.app(store, slug);
    const abs = store.resolve(store.projectPath(slug, 'source'));
    const present = await this.fs.lstat(path.join(abs, '.git')).then(() => true, () => false);
    let lastSync: SyncRecord | null = null;
    let recordError: string | null = null;
    try {
      lastSync = (await this.readRecords(store, slug)).at(-1) ?? null;
    } catch (e) {
      recordError = (e as Error).message;
    }
    const job = this.latestJob(slug);
    const stop = job && job.status === 'failed' ? this.stops.get(slug) : undefined;
    return {
      configured: app.source ? { repoUrl: app.source.repoUrl, branch: app.source.branch } : null,
      present,
      lastCommit: app.source?.lastCommit ?? null,
      lastSync,
      recordError,
      job: job ? { id: job.id, status: job.status, progress: job.progress, error: job.error, startedAt: job.startedAt, endedAt: job.endedAt, log: this.jobs.logOf(job.id).slice(-40) } : null,
      recloneSuggested: !!stop && stop.jobId === job?.id,
    };
  }

  private latestJob(slug: string): JobInfo | null {
    const mine = this.jobs.list().filter((j) => j.type === SOURCE_SYNC_JOB && j.project === slug);
    return mine.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1) ?? null;
  }

  // ---------- the job ----------

  private async run(ctx: JobContext<SyncParams>, slug: string): Promise<SyncResult> {
    const store = this.store();
    const app = await this.app(store, slug);
    const src = app.source;
    if (!src) throw new JobError('No source repository is configured for this project.');
    try {
      checkRepoUrl(src.repoUrl);
    } catch (e) {
      throw new JobError((e as Error).message);
    }
    await this.readRecords(store, slug); // a damaged record file stops the pull before git runs
    const projectAbs = store.resolve(store.projectPath(slug));
    const sourceAbs = path.join(projectAbs, 'source');
    const st = await this.fs.lstat(sourceAbs).catch(() => null);
    if (st?.isSymbolicLink()) throw new JobError('source/ is a link; QA Workbench does not follow links. Remove it and pull again.');
    if (st && !st.isDirectory()) throw new JobError('source/ is not a folder. Remove it and pull again.');

    const { git, must } = this.gitTools(ctx, 'Pull cancelled.', src);

    const v = await git(['--version'], projectAbs);
    if (v.code !== 0) throw new JobError('Git is not installed or cannot be started. Install Git, then pull again.');
    ctx.log(v.out[0] ?? 'git');
    const ver = gitVersion(v.out[0] ?? '');
    if (!ver || ver[0] < MIN_GIT[0] || (ver[0] === MIN_GIT[0] && ver[1] < MIN_GIT[1])) {
      throw new JobError(`Git ${MIN_GIT.join('.')} or newer is needed (found: ${v.out[0]?.trim() || 'unknown'}). Update Git, then pull again.`);
    }
    const excludes = effectiveExcludes(await this.editableExcludes(store));
    ctx.progress(0.05);

    const reclone = ctx.params.reclone || !st;
    let result: { kind: SyncRecord['kind']; from: string | null; to: string; changes: { status: ChangeStatus; path: string }[]; changeCount: number };
    if (reclone) {
      ctx.log(st ? `Re-cloning ${src.repoUrl} (${src.branch})` : `Cloning ${src.repoUrl} (${src.branch})`);
      result = await this.clone(git, must, store, slug, projectAbs, !!st, src, excludes);
    } else {
      ctx.log(`Pulling ${src.branch} from ${src.repoUrl}`);
      result = await this.update(git, must, sourceAbs, src, excludes);
    }
    ctx.progress(0.9);

    const record: SyncRecord = {
      at: (this.o.now?.() ?? new Date()).toISOString(),
      kind: result.kind,
      repoUrl: src.repoUrl,
      branch: src.branch,
      ...(result.from ? { from: result.from } : {}),
      to: result.to,
      changeCount: result.changeCount,
      changes: result.changes.slice(0, KEEP_CHANGES),
      truncated: result.changeCount > KEEP_CHANGES,
    };
    await this.queue.run(slug, async () => {
      const s = this.store();
      const records = await this.readRecords(s, slug);
      await s.writeData('sourceSync', s.projectPath(slug, 'knowledge', 'source-sync.yaml'), { schemaVersion: 1, syncs: [...records, record].slice(-KEEP_SYNCS) });
      // Record the commit in app.yaml unless the source settings changed while the pull ran.
      const fresh = await this.app(s, slug);
      if (fresh.source && fresh.source.repoUrl === src.repoUrl && fresh.source.branch === src.branch && fresh.source.lastCommit !== result.to) {
        await s.writeData('app', s.projectPath(slug, 'app.yaml'), { ...fresh, source: { ...fresh.source, lastCommit: result.to } } as never);
      }
    });
    this.onChanged(slug);
    ctx.progress(1);
    const upToDate = result.kind === 'update' && result.from === result.to;
    ctx.log(upToDate ? `Already up to date at ${result.to.slice(0, 12)}.` : `Now at ${result.to.slice(0, 12)}; ${result.changeCount} changed file(s).`);
    return { kind: result.kind, from: result.from, to: result.to, changeCount: result.changeCount, upToDate };
  }

  /** git with the restricted environment and safety options, run as part of a job (its log, its cancel). */
  private gitTools(ctx: JobContext<unknown>, cancelled: string, src?: { repoUrl: string; branch: string }): { git: Git; must: Must } {
    const env = gitEnv(this.o.env ?? process.env, this.o.platform);
    const git: Git = async (args, cwd) => {
      const out: string[] = [];
      const err: string[] = [];
      const exit = await runProcess(ctx, this.o.git ?? 'git', [...gitSafety(), ...args], {
        cwd,
        env,
        timeoutMs: TIMEOUTS.gitMs,
        logLine: (line, stream) => {
          (stream === 'stdout' ? out : err).push(line);
          return stream === 'stderr';
        },
      });
      if (ctx.signal.aborted) throw new JobError(cancelled);
      return { code: exit.code, out, err };
    };
    const must: Must = async (args, cwd, what) => {
      const r = await git(args, cwd);
      if (r.code !== 0) throw new JobError((src && remoteFailure(r.err, src.repoUrl, src.branch)) ?? `${what} failed (git exit ${r.code ?? 'none'}): ${r.err.at(-1) ?? ''}`.trim());
      return r.out;
    };
    return { git, must };
  }

  private async clone(
    git: Git,
    must: Must,
    store: FileStore,
    slug: string,
    projectAbs: string,
    replacing: boolean,
    src: { repoUrl: string; branch: string; lastCommit?: string },
    excludes: string[],
  ) {
    const tmpName = `.source-clone-${randomBytes(4).toString('hex')}`;
    const tmpAbs = path.join(projectAbs, tmpName);
    try {
      // No checkout until the exclusions are in place: excluded files are never written, not even briefly.
      await must(['clone', '--no-checkout', '--no-tags', '--single-branch', `--branch=${src.branch}`, '--', src.repoUrl, tmpName], projectAbs, 'Clone');
      await must(['sparse-checkout', 'set', '--no-cone', ...sparseLines(excludes)], tmpAbs, 'Setting excluded files');
      // Fills the work tree from HEAD (the cloned branch) under the sparse rules; no branch name on the command line.
      await must(['read-tree', '-mu', 'HEAD'], tmpAbs, 'Checkout');
      const excluded = await this.checkExcluded(git, must, tmpAbs, excludes);
      const to = (await must(['rev-parse', 'HEAD'], tmpAbs, 'Reading the commit'))[0]?.trim() ?? '';
      // A re-clone keeps the comparison with the commit QA Workbench last recorded, if it still exists.
      const from = src.lastCommit && (await git(['cat-file', '-e', `${src.lastCommit}^{commit}`], tmpAbs)).code === 0 ? await this.fullSha(must, tmpAbs, src.lastCommit) : null;
      let changes: Change[];
      if (from) changes = parseNameStatus(await must(['diff', '--name-status', '--no-renames', from, to, '--'], tmpAbs, 'Listing changes'));
      else changes = (await must(['ls-files'], tmpAbs, 'Listing files')).filter(Boolean).map((p) => ({ status: 'added' as const, path: unquoteGitPath(p) }));
      changes = changes.filter((c) => !excluded(c.path));
      await setTreeReadOnly(tmpAbs, true);
      // Swap: the new checkout replaces source/ only when complete.
      const rel = (n: string) => store.projectPath(slug, n);
      if (replacing) {
        const old = `.source-old-${randomBytes(4).toString('hex')}`;
        await store.renameDir(rel('source'), rel(old));
        try {
          await store.renameDir(rel(tmpName), rel('source'));
        } catch (e) {
          await store.renameDir(rel(old), rel('source')).catch(() => undefined);
          throw e;
        }
        await removeTree(path.join(projectAbs, old)).catch(() => undefined);
      } else {
        await store.renameDir(rel(tmpName), rel('source'));
      }
      return { kind: (replacing ? 'reclone' : 'clone') as SyncRecord['kind'], from, to, changes, changeCount: changes.length };
    } finally {
      await removeTree(tmpAbs).catch(() => undefined);
    }
  }

  private async update(git: Git, must: Must, dir: string, src: { repoUrl: string; branch: string }, excludes: string[]) {
    // source/ must be its own checkout of the configured repository and branch.
    const top = await git(['rev-parse', '--show-toplevel'], dir);
    const realDir = await this.fs.realpath(dir);
    const realTop = top.code === 0 ? await this.fs.realpath(top.out[0]?.trim() ?? '').catch(() => '') : '';
    if (top.code !== 0 || realTop !== realDir) throw new SyncStop('source/ is not a git checkout. Re-clone to replace it.');
    try {
      return await this.updateCheckout(git, must, dir, src, excludes);
    } finally {
      // Whatever happened (success, stop, failure): every file is read-only again (AC3).
      await setTreeReadOnly(dir, true);
    }
  }

  private async updateCheckout(git: Git, must: Must, dir: string, src: { repoUrl: string; branch: string }, excludes: string[]) {
    const url = (await git(['config', '--get', 'remote.origin.url'], dir)).out[0]?.trim() ?? '';
    if (url !== src.repoUrl) throw new SyncStop(`source/ is a checkout of ${url || 'another repository'}, but the project uses ${src.repoUrl}. Re-clone to switch.`);
    const branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir)).out[0]?.trim() ?? '';
    if (branch !== src.branch) throw new SyncStop(`source/ is on branch "${branch || '(detached)'}", but the project uses "${src.branch}". Re-clone to switch.`);
    // Local changes are reported, never discarded (FR-04 edge case).
    const dirty = (await must(['status', '--porcelain', '--untracked-files=all'], dir, 'Checking for local changes')).filter(Boolean);
    if (dirty.length) {
      const list = dirty.slice(0, 10).map((l) => unquoteGitPath(l.slice(3))).join(', ');
      throw new SyncStop(`source/ has ${dirty.length} local change(s) (${list}${dirty.length > 10 ? ', …' : ''}). Nothing was discarded. Undo them, or Re-clone.`);
    }
    const from = (await must(['rev-parse', 'HEAD'], dir, 'Reading the commit'))[0]?.trim() ?? '';
    // Only the pull may write in source/: files become writable here and read-only again in update().
    await setTreeReadOnly(dir, false);
    // chmod changed every file's ctime; refresh git's stat cache, or sparse-checkout may take an unchanged
    // file for a local change and leave an excluded file on disk (caught by checkExcluded, seen in tests).
    await must(['update-index', '-q', '--refresh'], dir, 'Refreshing the index');
    // Applied on every pull: removes files that became excluded (or were checked out before F1-05b),
    // and keeps excluded files of the fast-forward off the disk.
    await must(['sparse-checkout', 'set', '--no-cone', ...sparseLines(excludes)], dir, 'Setting excluded files');
    const tracking = `refs/remotes/origin/${src.branch}`;
    await must(['fetch', '--no-tags', 'origin', `+refs/heads/${src.branch}:${tracking}`], dir, 'Fetch');
    const ahead = Number((await must(['rev-list', '--count', `${tracking}..HEAD`], dir, 'Comparing'))[0] ?? '0');
    const behind = Number((await must(['rev-list', '--count', `HEAD..${tracking}`], dir, 'Comparing'))[0] ?? '0');
    if (ahead > 0 && behind > 0) throw new SyncStop(`The history of "${src.branch}" was rewritten (no fast-forward possible). Nothing was changed. Re-clone to start from the remote branch.`);
    if (ahead > 0) throw new SyncStop(`source/ has ${ahead} local commit(s) that are not on "${src.branch}". Nothing was changed. Re-clone to start from the remote branch.`);
    if (behind > 0) await must(['merge', '--ff-only', '--no-edit', tracking], dir, 'Fast-forward');
    const excluded = await this.checkExcluded(git, must, dir, excludes);
    const to = (await must(['rev-parse', 'HEAD'], dir, 'Reading the commit'))[0]?.trim() ?? '';
    const changes = from === to ? [] : parseNameStatus(await must(['diff', '--name-status', '--no-renames', from, to, '--'], dir, 'Listing changes')).filter((c) => !excluded(c.path));
    return { kind: 'update' as const, from, to, changes, changeCount: changes.length };
  }

  /**
   * After a checkout: every tracked file the patterns exclude must be skip-worktree (not on disk). If git
   * wrote one anyway, it is deleted and the pull fails (never expected; the patterns are a subset that git
   * and excludeMatcher read the same way). Returns the matcher, with git's case rule, for the change list.
   */
  private async checkExcluded(git: Git, must: Must, dir: string, excludes: string[]): Promise<(p: string) => string | null> {
    const ignoreCase = (await git(['config', '--bool', '--get', 'core.ignorecase'], dir)).out[0]?.trim() === 'true';
    const match = excludeMatcher(excludes, ignoreCase);
    const leaked: { path: string; pattern: string }[] = [];
    for (const line of await must(['ls-files', '-t'], dir, 'Checking excluded files')) {
      if (line.length < 3 || line.startsWith('S ')) continue;
      const rel = unquoteGitPath(line.slice(2));
      const pattern = match(rel);
      if (pattern) leaked.push({ path: rel, pattern });
    }
    if (!leaked.length) return match;
    const root = await this.fs.realpath(dir);
    for (const l of leaked) {
      const abs = path.resolve(root, l.path);
      if (abs.startsWith(root + path.sep)) await nodeFs.rm(abs, { force: true }).catch(() => undefined);
    }
    const list = leaked.slice(0, 5).map((l) => `${l.path} (${l.pattern})`).join(', ');
    throw new JobError(`Git checked out ${leaked.length} file(s) that should be excluded: ${list}. They were deleted; the pull stopped. Re-clone, or report this.`);
  }

  /**
   * Snapshot of source/ for an AI job's pre/post check (FR-04 AC3; called by the job, under the project
   * lock, so no pull runs in between). Reads only: `--no-optional-locks` keeps git status from writing the index.
   */
  async baseline(ctx: JobContext<unknown>, slug: string): Promise<SourceBaseline> {
    const store = this.store();
    const abs = store.resolve(store.projectPath(slug, 'source'));
    const st = await this.fs.lstat(abs).catch(() => null);
    const empty = createHash('sha256').digest('hex');
    if (!st) return { present: false, head: null, statusHash: empty, status: [], writable: [] };
    if (st.isSymbolicLink() || !st.isDirectory()) throw new JobError('source/ is not a folder; pull it again before running AI jobs.');
    const { git, must } = this.gitTools(ctx, 'Job cancelled.');
    const top = await git(['rev-parse', '--show-toplevel'], abs);
    const realTop = top.code === 0 ? await this.fs.realpath(top.out[0]?.trim() ?? '').catch(() => '') : '';
    if (realTop !== (await this.fs.realpath(abs))) throw new JobError('source/ is not a git checkout; Re-clone it before running AI jobs.');
    const head = (await must(['rev-parse', '--verify', 'HEAD'], abs, 'Reading source/ HEAD'))[0]?.trim() ?? null;
    const status = (await must(['--no-optional-locks', 'status', '--porcelain', '--ignored', '--untracked-files=all'], abs, 'Reading source/ status')).filter(Boolean);
    return {
      present: true,
      head,
      statusHash: createHash('sha256').update(status.join('\n')).digest('hex'),
      status: status.slice(0, KEEP_BASELINE_LINES),
      writable: (await writableFiles(abs)).slice(0, KEEP_BASELINE_LINES),
    };
  }

  /** The editable secret-file patterns (workbench.yaml), the agent configuration that is always excluded, and the defaults. */
  async excludes(): Promise<{ patterns: string[]; fixed: string[]; defaults: string[]; hash: string | null }> {
    const store = this.store();
    return { patterns: await this.editableExcludes(store), fixed: [...FIXED_EXCLUDES], defaults: [...DEFAULT_EXCLUDES], hash: await currentHash(store, WORKBENCH) };
  }

  /** Saves the editable list if workbench.yaml is still what the editor read (`expectedHash`); the next pull applies it. */
  async saveExcludes(patterns: string[], expectedHash: string | null): Promise<{ ok: true; hash: string | null } | { ok: false; errors: string[] }> {
    const list = patterns.map((p) => p.trim()).filter((p) => p && !(FIXED_EXCLUDES as readonly string[]).includes(p)).filter((p, i, a) => a.indexOf(p) === i);
    const errors = excludeListProblems(list);
    if (errors.length) return { ok: false, errors };
    const task = this.excludesTail.then(async () => {
      const store = this.store();
      await assertUnchanged(store, WORKBENCH, expectedHash);
      const wb = await store.readData('workbench', WORKBENCH);
      await store.writeData('workbench', WORKBENCH, { ...wb, sourceExcludes: list });
      return { ok: true as const, hash: await currentHash(store, WORKBENCH) };
    });
    this.excludesTail = task.catch(() => undefined);
    return task;
  }

  private async editableExcludes(store: FileStore): Promise<string[]> {
    try {
      return [...(await store.readData('workbench', WORKBENCH)).sourceExcludes];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [...DEFAULT_EXCLUDES];
      throw new JobError(`${WORKBENCH} cannot be used (${(e as Error).message}); the excluded-file list is unknown, so nothing was pulled.`);
    }
  }

  private async fullSha(must: Must, cwd: string, rev: string): Promise<string> {
    return (await must(['rev-parse', '--verify', `${rev}^{commit}`], cwd, 'Reading the commit'))[0]?.trim() ?? rev;
  }

  private async app(store: FileStore, slug: string): Promise<DataOf<'app'>> {
    try {
      return await store.readData('app', store.projectPath(slug, 'app.yaml'));
    } catch {
      throw new SourceError(`No project "${slug}".`);
    }
  }

  private async readRecords(store: FileStore, slug: string): Promise<SyncRecord[]> {
    const rel = store.projectPath(slug, 'knowledge', 'source-sync.yaml');
    try {
      return (await store.readData('sourceSync', rel)).syncs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new JobError(`${rel} cannot be used (${(e as Error).message}). Fix or restore it first; nothing was changed.`);
    }
  }
}
