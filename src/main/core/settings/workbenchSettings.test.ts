import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConflictError, currentHash } from '../approvals/projectQueue';
import { FileStore } from '../fileStore';
import { updateWorkbench, WORKBENCH_FILE } from './workbenchFile';
import { WorkbenchSettings, type WorkbenchForm } from './workbenchSettings';

let root: string;
const store = () => new FileStore(root);
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-wb-')));
  await store().writeData('workbench', WORKBENCH_FILE, { schemaVersion: 1, qaIdentity: { name: 'Asha', code: 'AS01' }, sourceExcludes: ['.env*'] });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const raw = async () => (await store().readData('workbench', WORKBENCH_FILE)) as unknown as Record<string, unknown>;

describe('WorkbenchSettings (FR-17 AC3)', () => {
  it('reads the form with defaults filled', async () => {
    const { form, hash } = await new WorkbenchSettings(store).get();
    expect(form).toEqual({
      qaIdentity: { name: 'Asha', code: 'AS01' },
      preferences: { runMode: 'watch', slowMoMs: 0, otpTimeoutSec: 300, workers: 2, retriesFast: 1, retriesWatch: 0, retentionRuns: 50 },
      blockedDomains: [],
      blockedPackages: [],
    });
    expect(hash).toBe(await currentHash(store(), WORKBENCH_FILE));
  });

  it('saves: names trimmed, domains in the guard form (lower case, IDNA, no trailing dot, *.), duplicates removed; other fields kept', async () => {
    const s = new WorkbenchSettings(store);
    const { form, hash } = await s.get();
    const next: WorkbenchForm = {
      qaIdentity: { name: '  Asha K ', code: ' AK02 ' },
      preferences: { ...form.preferences, runMode: 'fast', workers: 4, retentionRuns: 20 },
      blockedDomains: ['Shop.Example.COM', 'shop.example.com.', '*.Bücher.example', '  ', 'pay.example.com'],
      blockedPackages: [' com.example.prod ', 'com.example.prod', 'com.example.admin'],
    };
    const r = await s.save(next, hash);
    expect(r).toMatchObject({ ok: true, form: { qaIdentity: { name: 'Asha K', code: 'AK02' }, blockedDomains: ['shop.example.com', '*.xn--bcher-kva.example', 'pay.example.com'], blockedPackages: ['com.example.prod', 'com.example.admin'] } });
    expect((await raw())['sourceExcludes']).toEqual(['.env*']); // the excluded-files list is untouched
    expect(r.ok && r.hash).toBe(await currentHash(store(), WORKBENCH_FILE));
  });

  it('bad entries and out-of-range values are explained and nothing is written', async () => {
    const s = new WorkbenchSettings(store);
    const { form, hash } = await s.get();
    const before = await fs.readFile(path.join(root, WORKBENCH_FILE), 'utf8');
    expect(await s.save({ ...form, blockedDomains: ['ok.example.com', '', 'https://shop.example.com/x', 'bad host'] }, hash)).toEqual({
      ok: false,
      conflict: false,
      errors: [expect.stringMatching(/^Blocked domains: line 3 "https:\/\/shop\.example\.com\/x" is not a host name/), expect.stringMatching(/^Blocked domains: line 4 "bad host"/)],
    });
    const r = await s.save({ ...form, qaIdentity: { name: 'Asha', code: 'X' }, preferences: { ...form.preferences, workers: 99 }, blockedPackages: ['notapackage'] }, hash);
    expect(r).toMatchObject({ ok: false, conflict: false });
    expect(!r.ok && r.errors).toEqual(expect.arrayContaining([expect.stringMatching(/^Short code/), expect.stringMatching(/^Parallel workers/), expect.stringMatching(/^Blocked Android packages/)]));
    expect(await fs.readFile(path.join(root, WORKBENCH_FILE), 'utf8')).toBe(before);
  });

  it('a stale form is refused (conflict), the file is unchanged', async () => {
    const s = new WorkbenchSettings(store);
    const { form, hash } = await s.get();
    await s.save({ ...form, qaIdentity: { name: 'Other', code: 'OT01' } }, hash);
    expect(await s.save({ ...form, qaIdentity: { name: 'Late', code: 'LA01' } }, hash)).toEqual({ ok: false, conflict: true, errors: [expect.stringMatching(/changed since it was opened/)] });
    expect((await s.get()).form.qaIdentity).toEqual({ name: 'Other', code: 'OT01' });
  });

  it('two editors with the same starting hash: one wins, the other gets a conflict (shared queue, no lost update)', async () => {
    const h = await currentHash(store(), WORKBENCH_FILE);
    const results = await Promise.allSettled([
      updateWorkbench(store(), h, (wb) => ({ ...wb, sourceExcludes: ['*.pem'] })),
      updateWorkbench(store(), h, (wb) => ({ ...wb, qaIdentity: { name: 'Z', code: 'ZZ01' } })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
  });
});
