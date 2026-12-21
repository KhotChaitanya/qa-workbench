// Process trees for jobs (C-06b, FRS §3.3, design §3.1 and §4 row 18).
// macOS/Linux: the job's root process leads its own process group (detached). Stopping signals the
// group and every descendant, including descendants that made their own group (Playwright launches
// browsers with detached:true). The tree is snapshotted BEFORE any signal: once a parent dies its
// children are re-parented to launchd/init and can no longer be traced back to the job.
// Stop order: SIGINT (Claude, so it can end its turn) -> SIGTERM -> SIGKILL, each after a grace period.
// Windows: `taskkill /T /F` on the root (console children have no usable SIGINT) [inferred; checked in
// the Windows run before C-06b is ticked for Windows].
import { spawn as nodeSpawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export type StopSignal = 'SIGINT' | 'SIGTERM';

export interface SpawnTreeOptions {
  cwd: string;
  /** Full environment of the child. Required, so a job never inherits the app's environment by accident. */
  env: NodeJS.ProcessEnv;
  /** Aborting stops the tree (job cancel, app quit). */
  signal?: AbortSignal;
  /** Signals sent before SIGKILL, in order. Default ['SIGTERM']; Claude uses ['SIGINT', 'SIGTERM']. */
  stopSignals?: StopSignal[];
  /** Wait after each stop signal before the next (design §3.1: 10 s). */
  graceMs?: number;
  onStdout?: (line: string) => void;
  onStderr?: (line: string) => void;
  /** Keep stdin open for replies (OTP prompts). Default false: stdin is closed. */
  stdin?: boolean;
  /** Wall-clock limit; when it passes the tree is stopped and ExitInfo.timedOut is set. */
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when stop() (or the abort signal, or the timeout) ended the process. */
  stopped: boolean;
  timedOut: boolean;
}

export interface ProcessTree {
  pid: number;
  /** Resolves when the root process has exited and the tree has been stopped (if requested). */
  exited: Promise<ExitInfo>;
  write(text: string): void;
  /** Send one signal to the whole tree without escalating (e.g. SIGINT to Claude on a guard hit). */
  interrupt(sig?: StopSignal): Promise<void>;
  /** Stop the whole tree: stop signals with grace periods, then SIGKILL. Safe to call more than once. */
  stop(): Promise<void>;
}

/** Trees still running, for killAllTrees() at app quit. */
const live = new Set<() => Promise<void>>();

/**
 * Last step of app quit: SIGKILL (Windows: taskkill /T /F) every tree still running, without grace
 * periods, so no job process outlives the app even if a graceful stop is still in progress.
 */
export async function killAllTrees(): Promise<void> {
  await Promise.all([...live].map((kill) => kill().catch(() => undefined)));
}

export interface ProcEntry {
  ppid: number;
  pgid: number;
  /** Start time as printed by `ps -o lstart` (second resolution): identity check against pid reuse. */
  start: string;
}
export type ProcTable = Map<number, ProcEntry>;

/** pid -> {ppid, pgid, start} for every process, from `ps` (macOS and Linux). */
export async function processTable(): Promise<ProcTable> {
  const { stdout } = await execFileP('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  const t: ProcTable = new Map();
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) t.set(Number(m[1]), { ppid: Number(m[2]), pgid: Number(m[3]), start: m[4]! });
  }
  return t;
}

/** The root and all its descendants, by parent links, plus every member of their process groups. */
export function descendants(table: Map<number, { ppid: number; pgid: number }>, root: number): { pids: Set<number>; groups: Set<number> } {
  const children = new Map<number, number[]>();
  for (const [pid, { ppid }] of table) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  const pids = new Set<number>([root]);
  const queue = [root];
  while (queue.length) {
    for (const c of children.get(queue.pop()!) ?? []) {
      if (pids.has(c)) continue;
      pids.add(c);
      queue.push(c);
    }
  }
  // Groups led by a process of the tree (the root's own group, browsers' detached groups).
  const groups = new Set([...pids].filter((p) => table.get(p)?.pgid === p || p === root));
  for (const [pid, { pgid }] of table) if (groups.has(pgid)) pids.add(pid);
  return { pids, groups };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
const send = (target: number, sig: NodeJS.Signals): void => {
  try {
    process.kill(target, sig);
  } catch {
    // already gone
  }
};

export function spawnTree(command: string, args: string[], o: SpawnTreeOptions): ProcessTree {
  const platform = o.platform ?? process.platform;
  const win = platform === 'win32';
  const child: ChildProcess = nodeSpawn(command, args, {
    cwd: o.cwd,
    env: o.env,
    detached: !win, // own process group on macOS/Linux; on Windows detached would open a console
    windowsHide: true,
    shell: false,
    stdio: [o.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const pid = child.pid;
  lines(child.stdout, o.onStdout);
  lines(child.stderr, o.onStderr);

  let stopping: Promise<void> | null = null;
  let stopped = false;
  let rootExited = false;
  const rootExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      rootExited = true;
      resolve({ code, signal });
    });
    child.once('error', () => {
      rootExited = true;
      resolve({ code: null, signal: null });
    });
  });

  const waitGone = async (pids: Set<number>, ms: number): Promise<boolean> => {
    const until = Date.now() + ms;
    for (;;) {
      if ([...pids].every((p) => !alive(p))) return true;
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  const signalTree = async (sig: NodeJS.Signals, known: Set<number>): Promise<Set<number>> => {
    // Re-read the tree each time: new descendants may have started; known ones stay targeted.
    const table = await processTable().catch((): ProcTable => new Map());
    const { pids, groups } = pid !== undefined ? descendants(table, pid) : { pids: new Set<number>(), groups: new Set<number>() };
    for (const p of known) if (alive(p)) pids.add(p);
    for (const g of groups) send(-g, sig);
    for (const p of pids) send(p, sig);
    return pids;
  };

  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    stopped = true;
    stopping = (async () => {
      if (pid === undefined) return;
      if (win) {
        await execFileP('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => undefined);
        await rootExit;
        return;
      }
      const grace = o.graceMs ?? 10_000;
      let known = new Set<number>();
      for (const sig of o.stopSignals ?? ['SIGTERM']) {
        known = await signalTree(sig, known);
        if (await waitGone(known, grace)) return;
      }
      known = await signalTree('SIGKILL', known);
      await waitGone(known, 2_000);
    })();
    return stopping;
  };

  let knownForKill = new Set<number>();
  const forceKill = async (): Promise<void> => {
    stopped = true;
    if (pid === undefined || rootExited) return;
    if (win) {
      await execFileP('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => undefined);
      return;
    }
    knownForKill = await signalTree('SIGKILL', knownForKill);
  };
  live.add(forceKill);

  let timedOut = false;
  const timer = o.timeoutMs !== undefined ? setTimeout(() => {
    timedOut = true;
    void stop();
  }, o.timeoutMs) : undefined;

  if (o.signal) {
    if (o.signal.aborted) void stop();
    else o.signal.addEventListener('abort', () => void stop(), { once: true });
  }

  const exited = (async (): Promise<ExitInfo> => {
    const r = await rootExit;
    clearTimeout(timer);
    live.delete(forceKill);
    // The root may exit on its own while children it started live on: clean them up as well.
    if (!stopped && pid !== undefined && !win) {
      const table = await processTable().catch(() => null);
      if (table && [...descendants(table, pid).groups].some((g) => [...table.values()].some((t) => t.pgid === g))) {
        await signalTree('SIGTERM', new Set());
      }
    }
    if (stopping) await stopping;
    return { ...r, stopped, timedOut };
  })();

  return {
    pid: pid ?? -1,
    exited,
    write: (text) => {
      if (!child.stdin || child.stdin.destroyed) throw new Error('stdin is not open for this process');
      child.stdin.write(text);
    },
    interrupt: async (sig = 'SIGINT') => {
      if (pid === undefined || rootExited) return;
      if (win) {
        await stop(); // no console signals for a hidden child on Windows
        return;
      }
      await signalTree(sig, new Set());
    },
    stop,
  };
}

function lines(stream: NodeJS.ReadableStream | null, cb: ((line: string) => void) | undefined): void {
  if (!stream) return;
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      cb?.(buf.slice(0, i).replace(/\r$/, ''));
      buf = buf.slice(i + 1);
    }
    // a runaway line without newlines is flushed in pieces rather than growing without bound
    if (buf.length > 64 * 1024) {
      cb?.(buf);
      buf = '';
    }
  });
  stream.on('end', () => {
    if (buf) cb?.(buf.replace(/\r$/, ''));
    buf = '';
  });
}
