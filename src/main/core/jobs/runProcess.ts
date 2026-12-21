// Run a process tree as part of a job (C-06b): output goes to the job log, cancelling the job stops
// the tree, and the job's process is reachable for replies (OTP) and SIGINT.
import type { JobContext } from './jobRunner';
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
  return tree.exited;
}
