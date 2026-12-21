// The run record's `guard` section (C-09b, FRS §3.5 AC "Every run record lists the hosts contacted and
// the hosts blocked"). Built in the main process from the scope summary that GuardService.stop returns.
// The guard knows Playwright test ids; the run record names test cases, so the runner passes the map.
import type { DataOf } from '../schemas';
import type { RequestKind, ScopeSummary } from './guardCore';

export type RunGuardSection = DataOf<'run'>['guard'];

/**
 * Merge the guard's per-test blocks into the record shape: one entry per host, kind and test case,
 * counts added up. Blocks with no current test (between tests, or a test id the runner does not know)
 * keep no testCaseId. Order: by host, then kind, then test case.
 */
export function runGuardSection(summary: Pick<ScopeSummary, 'hostsContacted' | 'blocked'>, testCaseOf: (testId: string) => string | undefined): RunGuardSection {
  const merged = new Map<string, { host: string; kind: RequestKind; testCaseId?: string; count: number }>();
  for (const b of summary.blocked) {
    const testCaseId = b.testId !== undefined ? testCaseOf(b.testId) : undefined;
    const key = JSON.stringify([b.host, b.kind, testCaseId ?? null]);
    const e = merged.get(key) ?? { host: b.host, kind: b.kind, ...(testCaseId !== undefined ? { testCaseId } : {}), count: 0 };
    e.count += b.count;
    merged.set(key, e);
  }
  const blocked = [...merged.values()].sort(
    (a, b) => a.host.localeCompare(b.host) || a.kind.localeCompare(b.kind) || (a.testCaseId ?? '').localeCompare(b.testCaseId ?? ''),
  );
  return { hostsContacted: [...new Set(summary.hostsContacted)].sort(), blocked };
}
