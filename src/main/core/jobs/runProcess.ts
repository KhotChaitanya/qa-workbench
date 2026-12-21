// Run a process tree as part of a job (C-06b/c): output goes to the (masked) job log, cancelling the
// job stops the tree, the tree is recorded in a PID file while it runs, and a timeout fails the job.

/** Wall-clock limits (FRS FR-03 AC, design §4 row 1). */
export const TIMEOUTS = { aiRoundMs: 15 * 60_000, gitMs: 5 * 60_000 } as const;
import { JobError, type JobContext } from './jobRunner';
import { spawnTree, type ExitInfo, type ProcessTree, type SpawnTreeOptions } from './processTree';

export type RunProcessOptions = Omit<SpawnTreeOptions, 'signal' | 'onStdout' | 'onStderr'> & {
  /** Called for each stdout line before it is logged (e.g. the Claude stream-json parser). */
  onStdout?: (line: string) => void;
  /** Lines are logged unless this returns false (callers drop or mask lines here; masking is C-06c). */
  logLine?: (line: string, stream: 'stdout' | 'stderr') => boolean;
  /** Receives the tree as soon as it has started. */
  onStart?: (tree: ProcessTree) => void;
};

export async function runProcess(ctx: JobContext<unknown>, command: string, args: string[], o: RunProcessOptions): Promise<ExitInfo> {
  const { onStdout, logLine, onStart, ...spawnOpts } = o;
  const tree = spawnTree(command, args, {
    ...spawnOpts,
    signal: ctx.signal,
    onStdout: (line) => {
      onStdout?.(line);
      if (logLine?.(line, 'stdout') ?? true) ctx.log(line);
    },
    onStderr: (line) => {
      if (logLine?.(line, 'stderr') ?? true) ctx.log(`[stderr] ${line}`);
    },
  });
  onStart?.(tree);
  const untrack = tree.pid > 0 ? await ctx.trackProcess(tree.pid) : null;
  const exit = await tree.exited;
  // A root that ended on its own must not leave recorded groups (browsers) behind.
  await untrack?.({ killLeftovers: true });
  if (exit.timedOut) throw new JobError(`timed out after ${Math.round((spawnOpts.timeoutMs ?? 0) / 1000)} s`);
  return exit;
}
