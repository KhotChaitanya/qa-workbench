// Free disk space (C-13, FRS §23): warn below 2 GB, refuse to start a run below 500 MB.
// Measured on the data folder's volume, where runs write their evidence.
import * as nodeFs from 'node:fs/promises';

export const WARN_BELOW_BYTES = 2 * 1024 ** 3;
export const REFUSE_RUN_BELOW_BYTES = 500 * 1024 ** 2;

export type DiskLevel = 'ok' | 'low' | 'critical';

export interface DiskStatus {
  /** Bytes available to this user; null when it cannot be measured. */
  free: number | null;
  level: DiskLevel;
}

export class DiskSpaceError extends Error {
  constructor(readonly free: number) {
    super(`Only ${formatBytes(free)} free on the data folder's disk. Free at least ${formatBytes(REFUSE_RUN_BELOW_BYTES)} to start a run.`);
    this.name = 'DiskSpaceError';
  }
}

export const diskLevel = (free: number): DiskLevel => (free < REFUSE_RUN_BELOW_BYTES ? 'critical' : free < WARN_BELOW_BYTES ? 'low' : 'ok');

type StatFs = (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

export async function diskStatus(dir: string, statfs: StatFs = nodeFs.statfs): Promise<DiskStatus> {
  try {
    const s = await statfs(dir);
    const free = Number(s.bavail) * Number(s.bsize);
    if (!Number.isFinite(free) || free < 0) return { free: null, level: 'ok' };
    return { free, level: diskLevel(free) };
  } catch {
    // Unmeasurable (folder gone, network drive): not a reason to block; the write itself fails safely.
    return { free: null, level: 'ok' };
  }
}

/** Called by the run job before anything starts. */
export async function assertRunAllowed(dataRoot: string, statfs?: StatFs): Promise<void> {
  const s = await diskStatus(dataRoot, statfs);
  if (s.free !== null && s.level === 'critical') throw new DiskSpaceError(s.free);
}

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}
