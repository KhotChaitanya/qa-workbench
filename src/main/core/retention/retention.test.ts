import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { JobRunner } from '../jobs/jobRunner';
import { assertRunAllowed, diskLevel, diskStatus, DiskSpaceError, formatBytes, REFUSE_RUN_BELOW_BYTES, WARN_BELOW_BYTES } from './diskSpace';
import { RetentionService } from './retention';
import { RETENTION_JOB, retentionJob } from './retentionJob';

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-retention-')));
  root = path.join(tmp, 'data');
  outside = path.join(tmp, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const store = () => new FileStore(root);

/** A run folder with a record and evidence: trace.zip, video.webm, shot.png, guard.log, a nested trace. */
async function run(slug: string, id: string, day: number, o: { status?: string; bugRef?: string; record?: unknown } = {}) {
  const dir = path.join(root, 'runs', slug, id);
  await fs.mkdir(path.join(dir, 'test-results', 'login'), { recursive: true });
  const rec = o.record ?? {
    schemaVersion: 1, runId: id, project: slug, selection: { testCaseIds: ['TC-DEMO-LOGIN-001'] }, mode: 'fast',
    status: o.status ?? 'completed', startedAt: `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`,
    guard: { hostsContacted: [], blocked: [] },
    results: [{ testCaseId: 'TC-DEMO-LOGIN-001', status: 'failed', durationMs: 5, retries: 0, ...(o.bugRef ? { bugRef: o.bugRef } : {}) }],
  };
  await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(rec));
  for (const f of ['trace.zip', 'video.webm', 'shot.png', 'guard.log', 'test-results/login/trace.ZIP', 'test-results/login/video.mp4']) await fs.writeFile(path.join(dir, f), 'xxxx');
  return dir;
}
const files = async (dir: string) => (await fs.readdir(dir, { recursive: true })).map(String).sort();
const HEAVY_LEFT = ['test-results/login/trace.ZIP', 'test-results/login/video.mp4', 'trace.zip', 'video.webm'];

describe('RetentionService', () => {
  it('keeps the newest N runs whole; older runs lose only traces and videos', async () => {
    const dirs = [];
    for (let d = 1; d <= 5; d++) dirs.push(await run('demo', `run-${d}`, d));
    const r = await new RetentionService(store).pruneProject('demo', 2);
    expect(r).toMatchObject({ project: 'demo', runs: 5, kept: 2, pruned: 3, filesDeleted: 12, bytesFreed: 48, skipped: [] });
    for (const d of dirs.slice(3)) expect(await files(d)).toEqual(expect.arrayContaining(HEAVY_LEFT)); // run-4, run-5 newest
    for (const d of dirs.slice(0, 3)) expect(await files(d)).toEqual(['guard.log', 'run.json', 'shot.png', 'test-results', 'test-results/login']);
  });

  it('never prunes a run with a filed bug, or one still running', async () => {
    const bug = await run('demo', 'old-bug', 1, { bugRef: 'DEMO-42' });
    const live = await run('demo', 'old-live', 2, { status: 'running' });
    await run('demo', 'new', 9);
    const r = await new RetentionService(store).pruneProject('demo', 1);
    expect(r).toMatchObject({ kept: 3, pruned: 0, filesDeleted: 0 });
    expect(await files(bug)).toEqual(expect.arrayContaining(HEAVY_LEFT));
    expect(await files(live)).toEqual(expect.arrayContaining(HEAVY_LEFT));
  });

  it('leaves runs it cannot verify alone and reports them', async () => {
    await run('demo', 'new', 9);
    const noRecord = path.join(root, 'runs/demo/no-record');
    await fs.mkdir(noRecord, { recursive: true });
    await fs.writeFile(path.join(noRecord, 'trace.zip'), 'x');
    const other = await run('demo', 'other', 1, { record: { schemaVersion: 1, runId: 'someone-else', project: 'demo', selection: { testCaseIds: ['TC-DEMO-LOGIN-001'] }, mode: 'fast', startedAt: '2026-12-01T10:00:00.000Z', guard: { hostsContacted: [], blocked: [] }, results: [] } });
    const broken = await run('demo', 'broken', 2, { record: { not: 'a run' } });
    const r = await new RetentionService(store).pruneProject('demo', 1);
    expect(r.skipped.map((s) => s.runId).sort()).toEqual(['broken', 'no-record', 'other']);
    expect(r.filesDeleted).toBe(0);
    for (const d of [noRecord, other, broken]) expect((await files(d)).some((f) => f.endsWith('.zip'))).toBe(true);
  });

  it('never follows symlinks out of the data folder', async () => {
    await run('demo', 'new', 9);
    const old = await run('demo', 'old', 1);
    // a symlinked folder and a symlinked file inside an old run, both pointing outside
    await fs.writeFile(path.join(outside, 'keep.zip'), 'precious');
    await fs.mkdir(path.join(outside, 'dir'));
    await fs.writeFile(path.join(outside, 'dir', 'trace.zip'), 'precious');
    await fs.symlink(path.join(outside, 'dir'), path.join(old, 'linked-dir'));
    await fs.symlink(path.join(outside, 'keep.zip'), path.join(old, 'linked.zip'));
    // a whole run folder and a whole project folder that are symlinks
    await fs.mkdir(path.join(outside, 'runfolder'));
    await fs.writeFile(path.join(outside, 'runfolder', 'trace.zip'), 'precious');
    await fs.symlink(path.join(outside, 'runfolder'), path.join(root, 'runs/demo/linked-run'));
    await fs.symlink(outside, path.join(root, 'runs/evil'));
    const reports = await new RetentionService(store).pruneAll(1);
    expect(reports.map((r) => r.project)).toEqual(['demo']);
    expect(await files(outside)).toEqual(['dir', 'dir/trace.zip', 'keep.zip', 'runfolder', 'runfolder/trace.zip']);
    expect(await fs.readFile(path.join(outside, 'keep.zip'), 'utf8')).toBe('precious');
    // the real heavy files of the old run are gone, the symlinks themselves stay
    expect(await files(old)).not.toContain('trace.zip');
    expect(await files(old)).toContain('linked.zip');
  });

  it('a project folder that is itself a symlink is refused when named directly', async () => {
    await fs.mkdir(path.join(outside, 'r1'), { recursive: true });
    await fs.mkdir(path.join(root, 'runs'), { recursive: true });
    await fs.symlink(outside, path.join(root, 'runs/evil'));
    await fs.writeFile(path.join(outside, 'r1', 'trace.zip'), 'precious');
    await fs.writeFile(path.join(outside, 'r1', 'run.json'), JSON.stringify({ schemaVersion: 1, runId: 'r1', project: 'evil', selection: { testCaseIds: ['TC-DEMO-LOGIN-001'] }, mode: 'fast', startedAt: '2026-12-01T10:00:00.000Z', guard: { hostsContacted: [], blocked: [] }, results: [] }));
    await new RetentionService(store).pruneProject('evil', 1).catch(() => undefined);
    await new RetentionService(store).pruneProject('evil', 1000).catch(() => undefined);
    expect(await fs.readFile(path.join(outside, 'r1', 'trace.zip'), 'utf8')).toBe('precious');
  });

  it('validates its inputs and stops when aborted', async () => {
    const svc = new RetentionService(store);
    await expect(svc.pruneProject('../x', 5)).rejects.toThrow(/slug/);
    await expect(svc.pruneProject('demo', 0)).rejects.toThrow(/keep/);
    for (let d = 1; d <= 3; d++) await run('demo', `run-${d}`, d);
    const ac = new AbortController();
    ac.abort();
    expect((await svc.pruneProject('demo', 1, ac.signal)).filesDeleted).toBe(0);
  });

  it('runs as a job with its own lock and logs a summary', async () => {
    for (let d = 1; d <= 3; d++) await run('demo', `run-${d}`, d);
    const jobs = new JobRunner();
    jobs.register(RETENTION_JOB, retentionJob(new RetentionService(store), async () => 1));
    const id = jobs.submit(RETENTION_JOB, null, {});
    const info = await jobs.wait(id);
    expect(info.status).toBe('succeeded');
    expect(info.locks).toEqual(['retention']);
    expect(jobs.logOf(id).join('\n')).toMatch(/demo: 3 runs, 1 kept, 2 pruned, 8 files/);
  });

  it('is refused as a job while the data folder is read-only', () => {
    const jobs = new JobRunner({ isReadOnly: () => true });
    jobs.register(RETENTION_JOB, retentionJob(new RetentionService(store), async () => 1));
    expect(() => jobs.submit(RETENTION_JOB, null, {})).toThrow(/read-only/);
  });
});

describe('disk space', () => {
  const fake = (free: number) => async () => ({ bavail: free / 4096, bsize: 4096 });
  it('levels: ok from 2 GB, low below, critical below 500 MB', () => {
    expect(diskLevel(WARN_BELOW_BYTES)).toBe('ok');
    expect(diskLevel(WARN_BELOW_BYTES - 1)).toBe('low');
    expect(diskLevel(REFUSE_RUN_BELOW_BYTES)).toBe('low');
    expect(diskLevel(REFUSE_RUN_BELOW_BYTES - 1)).toBe('critical');
  });
  it('measures available bytes and treats an unmeasurable disk as ok', async () => {
    expect(await diskStatus('/x', fake(1024 ** 3))).toEqual({ free: 1024 ** 3, level: 'low' });
    expect(await diskStatus('/x', async () => ({ bavail: 10n, bsize: 4096n }))).toEqual({ free: 40960, level: 'critical' });
    expect(await diskStatus('/x', async () => { throw new Error('ENOENT'); })).toEqual({ free: null, level: 'ok' });
    const real = await diskStatus(tmp);
    expect(real.free).toBeGreaterThan(0);
  });
  it('refuses a run below 500 MB only', async () => {
    await expect(assertRunAllowed('/x', fake(400 * 1024 ** 2))).rejects.toThrow(DiskSpaceError);
    await expect(assertRunAllowed('/x', fake(400 * 1024 ** 2))).rejects.toThrow(/400 MB free/);
    await expect(assertRunAllowed('/x', fake(600 * 1024 ** 2))).resolves.toBeUndefined();
    await expect(assertRunAllowed('/x', async () => { throw new Error('x'); })).resolves.toBeUndefined();
  });
  it('formats sizes for people', () => {
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.5 GB');
    expect(formatBytes(500 * 1024 ** 2)).toBe('500 MB');
    expect(formatBytes(2048)).toBe('2 KB');
  });
});
