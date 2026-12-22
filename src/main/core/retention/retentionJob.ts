// The retention job (C-13): one pass over every project's runs. Started after the data folder opens
// and, from F2, after each finished run. Its own lock, so it never waits for a long AI job; runs still
// in progress are skipped by RetentionService itself.
import type { JobDefinition } from '../jobs/jobRunner';
import type { RetentionReport, RetentionService } from './retention';
import { formatBytes } from './diskSpace';

export const RETENTION_JOB = 'retention';

export function retentionJob(svc: RetentionService, keepRuns: () => Promise<number>): JobDefinition<Record<string, never>, RetentionReport[]> {
  return {
    locks: () => ['retention'],
    writesData: true,
    async run(ctx) {
      const keep = await keepRuns();
      ctx.log(`keeping traces and videos of the newest ${keep} runs per project, and of every run with a filed bug`);
      const reports = await svc.pruneAll(keep, ctx.signal);
      for (const r of reports) {
        ctx.log(`${r.project}: ${r.runs} runs, ${r.kept} kept, ${r.pruned} pruned, ${r.filesDeleted} files (${formatBytes(r.bytesFreed)}) removed`);
        for (const s of r.skipped) ctx.log(`${r.project}/${s.runId}: skipped (${s.reason})`);
      }
      return reports;
    },
  };
}
