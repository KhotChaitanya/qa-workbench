// PID files and the orphan sweep (C-06c, FRS §3.3 "orphans are killed on next launch", design §4 row 18).
// While a job's process tree runs, userData/jobs/pids/<jobId>-<pid>.json lists every process group in
// the tree with its leader's start time, refreshed every few seconds (this also catches browsers that
// Playwright starts in their own group). At startup, and when a tree ends on its own, recorded groups
// that still have members are killed.
// Identity rule (POSIX): a process-group id cannot be reused while any member of the group is alive.
// So a recorded group with members is ours unless its leader is alive with a DIFFERENT start time
// (the group emptied, the id was reused and the new process made itself a leader): then it is skipped.
// Windows: the root pid with its start time, killed with `taskkill /T /F` [inferred; Windows run].
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { FileStore } from '../fileStore';
import { descendants, processTable, type ProcTable } from './processTree';

const execFileP = promisify(execFile);

interface PidFile {
  v: 1;
  jobId: string;
  platform: NodeJS.Platform;
  root: { pid: number; start: string };
  groups: { pgid: number; start: string }[];
  updatedAt: string;
}

export interface SweepResult {
  files: number;
  killedGroups: number[];
  skippedGroups: number[];
}

export interface PidRegistryOptions {
  platform?: NodeJS.Platform;
  /** How often a running tree is re-read for new process groups. */
  snapshotMs?: number;
  table?: () => Promise<ProcTable>;
  /** Windows process start time (PowerShell); injectable for tests. */
  winStart?: (pid: number) => Promise<string | null>;
}

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export class PidRegistry {
  private readonly store: FileStore;
  private readonly platform: NodeJS.Platform;
  private readonly table: () => Promise<ProcTable>;
  private readonly winStart: (pid: number) => Promise<string | null>;

  constructor(readonly dir: string, private readonly o: PidRegistryOptions = {}) {
    this.store = new FileStore(dir);
    this.platform = o.platform ?? process.platform;
    this.table = o.table ?? processTable;
    this.winStart = o.winStart ?? windowsStartTime;
  }

  /**
   * Record a running tree. Returns `untrack`: with `killLeftovers`, recorded groups still alive are
   * killed (a root that exited on its own must not leave browsers behind); then the file is removed.
   */
  async track(jobId: string, pid: number): Promise<(opts?: { killLeftovers?: boolean }) => Promise<void>> {
    if (!ID_RE.test(jobId) || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid job id or pid');
    const name = `${jobId}-${pid}.json`;
    const file: PidFile = { v: 1, jobId, platform: this.platform, root: { pid, start: '' }, groups: [], updatedAt: '' };
    let chain = Promise.resolve();
    let done = false;

    const refresh = async (): Promise<void> => {
      if (this.platform === 'win32') {
        file.root.start ||= (await this.winStart(pid)) ?? '';
      } else {
        const t = await this.table().catch((): ProcTable => new Map());
        const rootEntry = t.get(pid);
        // Root gone (exited, or killed by a sweep): nothing new to learn, and the file must not be
        // written again after someone else removed it.
        if (!rootEntry || (file.root.start && rootEntry.start !== file.root.start)) return;
        file.root.start ||= rootEntry.start;
        const known = new Set(file.groups.map((g) => g.pgid));
        for (const g of descendants(t, pid).groups) {
          const leader = t.get(g);
          if (leader && !known.has(g)) file.groups.push({ pgid: g, start: leader.start });
        }
      }
      file.updatedAt = new Date().toISOString();
      if (!done) await this.store.writeAtomic(name, JSON.stringify(file));
    };
    const queue = () => (chain = chain.then(refresh).catch(() => undefined));
    await queue();
    const timer = setInterval(() => void queue(), this.o.snapshotMs ?? 2000);
    timer.unref();

    return async (opts = {}) => {
      clearInterval(timer);
      await chain;
      done = true;
      if (opts.killLeftovers) await this.killRecorded(file).catch(() => undefined);
      await fs.rm(path.join(this.dir, name), { force: true });
    };
  }

  /** Startup: kill what crashed runs left behind and remove their PID files. */
  async sweep(): Promise<SweepResult> {
    const result: SweepResult = { files: 0, killedGroups: [], skippedGroups: [] };
    let names: string[];
    try {
      names = (await fs.readdir(this.dir)).filter((n) => n.endsWith('.json'));
    } catch {
      return result;
    }
    for (const n of names) {
      result.files++;
      try {
        const f = parse(await this.store.readText(n));
        if (f) {
          const r = await this.killRecorded(f);
          result.killedGroups.push(...r.killed);
          result.skippedGroups.push(...r.skipped);
        }
      } catch {
        // unreadable file: removed below
      }
      await fs.rm(path.join(this.dir, n), { force: true });
    }
    return result;
  }

  private async killRecorded(f: PidFile): Promise<{ killed: number[]; skipped: number[] }> {
    const killed: number[] = [];
    const skipped: number[] = [];
    if (f.platform === 'win32') {
      if (this.platform !== 'win32' || !f.root.start) return { killed, skipped };
      const now = await this.winStart(f.root.pid);
      if (now === f.root.start) {
        await execFileP('taskkill', ['/PID', String(f.root.pid), '/T', '/F']).catch(() => undefined);
        killed.push(f.root.pid);
      } else if (now) skipped.push(f.root.pid);
      return { killed, skipped };
    }
    const t = await this.table();
    const groups = f.groups.length ? f.groups : f.root.start ? [{ pgid: f.root.pid, start: f.root.start }] : [];
    for (const g of groups) {
      const members = [...t].filter(([, e]) => e.pgid === g.pgid).map(([p]) => p);
      if (members.length === 0) continue;
      const leader = t.get(g.pgid);
      if (leader && leader.start !== g.start) {
        skipped.push(g.pgid);
        continue;
      }
      try {
        process.kill(-g.pgid, 'SIGKILL');
      } catch {
        // gone meanwhile
      }
      for (const m of members) {
        try {
          process.kill(m, 'SIGKILL');
        } catch {
          // gone
        }
      }
      killed.push(g.pgid);
    }
    return { killed, skipped };
  }
}

function parse(text: string): PidFile | null {
  const f = JSON.parse(text) as Partial<PidFile>;
  const int = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 1;
  if (f.v !== 1 || typeof f.platform !== 'string' || !f.root || !int(f.root.pid) || typeof f.root.start !== 'string' || !Array.isArray(f.groups)) return null;
  // pgid 1 (launchd/init) or invalid entries are never targeted
  const groups = f.groups.filter((g) => int(g?.pgid) && typeof g.start === 'string' && g.start.length > 0);
  return { ...(f as PidFile), groups };
}

async function windowsStartTime(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`], { windowsHide: true, timeout: 10_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
