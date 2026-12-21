// The "runtime.install" job (C-10b): runs RuntimeInstaller under the JobRunner, so the install shows
// progress and a log, can be cancelled, its processes are tracked for the orphan sweep, and only one
// install runs at a time (lock "runtime").
import { JobError, type JobDefinition } from '../jobs/jobRunner';
import { runProcess } from '../jobs/runProcess';
import { RuntimeInstaller } from './runtimeInstaller';
import type { RuntimeManager, RuntimeStatus } from './runtimeManager';

export const RUNTIME_INSTALL_JOB = 'runtime.install';
export const RUNTIME_LOCK = 'runtime';

export function runtimeInstallJob(manager: RuntimeManager): JobDefinition<Record<string, never>, RuntimeStatus> {
  return {
    locks: () => [RUNTIME_LOCK],
    writesData: false, // userData only; allowed while the data folder is read-only
    run: (ctx) =>
      new RuntimeInstaller({
        manager,
        signal: ctx.signal,
        log: (l) => ctx.log(l),
        progress: (p) => ctx.progress(p),
        exec: async (file, args, o) => {
          const exit = await runProcess(ctx, file, args, { cwd: o.cwd, env: o.env, timeoutMs: o.timeoutMs });
          if (ctx.signal.aborted) throw new JobError('runtime install cancelled');
          if (exit.code !== 0) throw new JobError(`${args[1] === 'ci' ? 'npm ci' : 'playwright install'} failed (exit ${exit.code ?? exit.signal})`);
        },
      }).install(),
  };
}
