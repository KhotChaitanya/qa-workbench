import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { labelSegment, ReleaseError, ReleaseNotes, type AddRequest } from './releaseNotes';

const APP = {
  schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web'],
  web: {
    baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com'],
    loginType: 'password', roles: ['viewer'], loginCheckUrl: 'https://staging.demo.example.com/me', loggedInSelector: '#avatar', exploreRole: 'viewer',
  },
} as const;

let tmp: string;
let root: string;
let outside: string;
let changed: string[];
let picks: (string | null)[];
let asked: { title: string; extensions: readonly string[] }[];

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-rel-')));
  root = path.join(tmp, 'data');
  outside = path.join(tmp, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  changed = [];
  picks = [];
  asked = [];
  const s = new FileStore(root);
  await s.writeData('workbench', 'workbench.yaml', { schemaVersion: 1, qaIdentity: { name: 'QA', code: 'QA01' } });
  await s.writeData('app', 'apps/demo/app.yaml', APP as never);
  await s.writeData('releaseManifest', 'apps/demo/release-notes/manifest.yaml', { schemaVersion: 1, releases: [] });
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const svc = (o: { maxBytes?: number } = {}) =>
  new ReleaseNotes(() => new FileStore(root), async (x) => (asked.push(x), picks.shift() ?? null), new ProjectQueue(), (s) => void changed.push(s), o);
async function note(name: string, content: string | Buffer = '# Notes\n- Added export') {
  const p = path.join(outside, name);
  await fs.writeFile(p, content);
  picks.push(p);
  return p;
}
/** A service whose manifest writes fail (disk full). */
function failingSvc() {
  const store = () => {
    const s = new FileStore(root);
    const write = s.writeData.bind(s);
    s.writeData = (async (kind: string, rel: string, data: unknown) => {
      if (kind === 'releaseManifest') throw new Error('disk full');
      return write(kind as never, rel, data as never);
    }) as FileStore['writeData'];
    return s;
  };
  return new ReleaseNotes(store, async () => picks.shift() ?? null, new ProjectQueue());
}
const req = (o: Partial<AddRequest> = {}): AddRequest => ({ slug: 'demo', label: 'Sprint 14', stagingDeployedOn: '2026-12-20', status: 'on-staging', noteType: 'delta', ...o });
const manifest = () => new FileStore(root).readData('releaseManifest', 'apps/demo/release-notes/manifest.yaml');
const relDir = (...p: string[]) => path.join(root, 'apps/demo/release-notes', ...p);
const exists = (p: string) => fs.access(p).then(() => true, () => false);

describe('add a release (FR-03 US-RN-01)', () => {
  it('creates <date>_<label>/raw/<file> and a manifest entry (AC1, AC2)', async () => {
    await note('Sprint 14 notes.md');
    const r = await svc().pickAndAdd(req({ label: '  Sprint   14 ', buildLabel: 'b-512', jiraFixVersion: 'WEB 14' }));
    expect(asked).toEqual([{ title: 'Choose the release notes', extensions: ['pdf', 'docx', 'md', 'txt'] }]);
    const entry = { id: '2026-12-20_Sprint-14', folder: '2026-12-20_Sprint-14', label: 'Sprint 14', stagingDeployedOn: '2026-12-20', buildLabel: 'b-512', status: 'on-staging', noteType: 'delta', jiraFixVersion: 'WEB 14', review: 'pending' };
    expect(r).toEqual({ cancelled: false, released: [], release: { ...entry, location: 'release-notes/2026-12-20_Sprint-14', files: ['Sprint 14 notes.md'] } });
    expect(await manifest()).toEqual({ schemaVersion: 1, releases: [entry] });
    expect(await fs.readFile(relDir('2026-12-20_Sprint-14/raw/Sprint 14 notes.md'), 'utf8')).toBe('# Notes\n- Added export');
    expect(changed).toEqual(['demo']);
  });

  it('labels of any versioning scheme become safe folder names', () => {
    expect(labelSegment('v2.3.1')).toBe('v2.3.1');
    expect(labelSegment('Release 2026/12 – Café')).toBe('Release-2026-12-Cafe');
    expect(labelSegment('..hidden..')).toBe('hidden');
    expect(labelSegment('***')).toBe('release');
    expect(labelSegment('x'.repeat(80))).toHaveLength(60);
  });

  it('notes received before deployment go to _incoming/ with status incoming (AC3)', async () => {
    await note('n.txt', 'notes');
    const r = await svc().pickAndAdd(req({ status: 'incoming', label: 'v2.4' }));
    expect(r).toMatchObject({ release: { id: '2026-12-20_v2-4', folder: '2026-12-20_v2.4', status: 'incoming', location: 'release-notes/_incoming/2026-12-20_v2.4', files: ['n.txt'] } });
    expect(await exists(relDir('_incoming/2026-12-20_v2.4/raw/n.txt'))).toBe(true);
    expect(await exists(relDir('2026-12-20_v2.4'))).toBe(false);
  });

  it('same date and label: the folder and id get a suffix, also when only a folder exists on disk', async () => {
    const m = svc();
    await note('a.md');
    await m.pickAndAdd(req({ status: 'released' }));
    await note('b.md');
    expect(await m.pickAndAdd(req({ status: 'released' }))).toMatchObject({ release: { id: '2026-12-20_Sprint-14-2', folder: '2026-12-20_Sprint-14-2' } });
    await fs.mkdir(relDir('_incoming/2026-12-20_Sprint-14-3'), { recursive: true });
    await note('c.md');
    expect(await m.pickAndAdd(req({ status: 'released' }))).toMatchObject({ release: { folder: '2026-12-20_Sprint-14-4' } });
  });

  it('long labels still fit the schema with a suffix', async () => {
    const m = svc();
    const label = 'L'.repeat(150);
    await note('a.md');
    await m.pickAndAdd(req({ label, status: 'released' }));
    await note('b.md');
    const r = await m.pickAndAdd(req({ label, status: 'released' }));
    expect(r).toMatchObject({ release: { folder: `2026-12-20_${'L'.repeat(55)}-2` } });
  });

  it('exactly one release on staging: another needs confirmation and moves the previous to released (AC4)', async () => {
    const m = svc();
    await note('a.md');
    await m.pickAndAdd(req({ label: 'S14' }));
    await note('b.md');
    await expect(m.pickAndAdd(req({ label: 'S15', stagingDeployedOn: '2026-12-27' }))).rejects.toThrow(/"S14" is on staging now\. Confirm/);
    expect(asked).toHaveLength(1); // refused before the dialog
    const r = await m.pickAndAdd(req({ label: 'S15', stagingDeployedOn: '2026-12-27', confirmPrevious: true }));
    expect(r).toMatchObject({ released: ['2026-12-20_S14'], release: { status: 'on-staging' } });
    expect((await manifest()).releases.map((x) => [x.label, x.status])).toEqual([['S14', 'released'], ['S15', 'on-staging']]);
    // Incoming and released releases do not touch the one on staging.
    await note('c.md');
    await m.pickAndAdd(req({ label: 'S16', status: 'incoming' }));
    expect((await manifest()).releases.filter((x) => x.status === 'on-staging').map((x) => x.label)).toEqual(['S15']);
  });

  it('two releases put on staging at the same time: the second is refused inside the queue, nothing left behind', async () => {
    const m = svc();
    await note('a.md');
    await note('b.md');
    // Both pass the check before the dialog; whichever enters the queue first wins (order is not fixed).
    const results = await Promise.allSettled([m.pickAndAdd(req({ label: 'A' })), m.pickAndAdd(req({ label: 'B' }))]);
    const won = results.flatMap((x) => (x.status === 'fulfilled' && !x.value.cancelled ? [x.value.release.label] : []));
    const lost = results.flatMap((x) => (x.status === 'rejected' ? [(x.reason as Error).message] : []));
    expect(won).toHaveLength(1);
    expect(lost).toEqual([expect.stringMatching(new RegExp(`"${won[0]}" is on staging now`))]);
    expect((await manifest()).releases.map((x) => [x.label, x.status])).toEqual([[won[0], 'on-staging']]);
    expect((await fs.readdir(relDir())).sort()).toEqual([`2026-12-20_${won[0]}`, 'manifest.yaml']);
  });

  it('hotfix parent must exist and have reached staging', async () => {
    const m = svc();
    await note('a.md');
    await m.pickAndAdd(req({ label: 'S14' }));
    await note('b.md');
    await m.pickAndAdd(req({ label: 'S15', status: 'incoming' }));
    await expect(m.pickAndAdd(req({ label: 'HF', parent: 'nope', status: 'released' }))).rejects.toThrow(/parent release "nope" does not exist/);
    await expect(m.pickAndAdd(req({ label: 'HF', parent: '2026-12-20_S15', status: 'released' }))).rejects.toThrow(/still incoming/);
    await note('hf.md');
    const r = await m.pickAndAdd(req({ label: 'S14.1 hotfix', parent: '2026-12-20_S14', confirmPrevious: true, stagingDeployedOn: '2026-12-22' }));
    expect(r).toMatchObject({ release: { parent: '2026-12-20_S14', folder: '2026-12-22_S14.1-hotfix', id: '2026-12-22_S14-1-hotfix' }, released: ['2026-12-20_S14'] });
  });

  it('checks the input before the dialog opens', async () => {
    const m = svc();
    await expect(m.pickAndAdd(req({ label: '   ' }))).rejects.toThrow(/Enter a release label/);
    await expect(m.pickAndAdd(req({ label: 'x'.repeat(201) }))).rejects.toThrow(/label is longer than 200/);
    await expect(m.pickAndAdd(req({ buildLabel: 'b'.repeat(201) }))).rejects.toThrow(/build label is longer/);
    await expect(m.pickAndAdd(req({ stagingDeployedOn: '2026-02-30' }))).rejects.toThrow(/valid YYYY-MM-DD/);
    await expect(m.pickAndAdd(req({ stagingDeployedOn: '20-12-2026' }))).rejects.toThrow(/valid YYYY-MM-DD/);
    await expect(m.pickAndAdd(req({ status: 'rolled-back' as never }))).rejects.toThrow(/incoming, on staging or released/);
    await expect(m.pickAndAdd(req({ noteType: 'full' as never }))).rejects.toThrow(/delta or cumulative/);
    await expect(m.pickAndAdd(req({ slug: 'other' }))).rejects.toThrow(/No project "other"/);
    expect(asked).toEqual([]);
  });

  it('cancel, wrong format, damaged or protected files, empty and oversized files leave nothing behind', async () => {
    const m = svc({ maxBytes: 100 });
    expect(await m.pickAndAdd(req())).toEqual({ cancelled: true });
    await note('notes.html', '<p>x</p>');
    await expect(m.pickAndAdd(req())).rejects.toThrow(/must be \.pdf, \.docx, \.md, \.txt/);
    await note('fake.pdf', 'not a pdf');
    await expect(m.pickAndAdd(req())).rejects.toThrow(ReleaseError);
    await note('locked.pdf', '%PDF-1.7 /Encrypt');
    await expect(m.pickAndAdd(req())).rejects.toThrow(/password-protected/);
    await note('empty.md', '');
    await expect(m.pickAndAdd(req())).rejects.toThrow(/empty/);
    await note('big.md', 'x'.repeat(101));
    await expect(m.pickAndAdd(req())).rejects.toThrow(/larger than/);
    expect((await manifest()).releases).toEqual([]);
    expect((await fs.readdir(relDir())).sort()).toEqual(['manifest.yaml']);
    expect(changed).toEqual([]);
  });

  it('a damaged manifest is reported, blocks adding and is never overwritten', async () => {
    await fs.writeFile(relDir('manifest.yaml'), 'schemaVersion: 1\nreleases: [{broken\n');
    const m = svc();
    expect(await m.list('demo')).toMatchObject({ releases: [], error: expect.stringMatching(/cannot be used/) });
    await note('a.md');
    await expect(m.pickAndAdd(req())).rejects.toThrow(/cannot be used .*nothing was changed/);
    expect(asked).toEqual([]);
    expect(await fs.readFile(relDir('manifest.yaml'), 'utf8')).toBe('schemaVersion: 1\nreleases: [{broken\n');
  });

  it('a manifest write that fails removes the new folder', async () => {
    await note('a.md');
    await expect(failingSvc().pickAndAdd(req())).rejects.toThrow(/disk full/);
    expect(await exists(relDir('2026-12-20_Sprint-14'))).toBe(false);
    expect((await manifest()).releases).toEqual([]);
  });
});

describe('status changes', () => {
  async function seed() {
    const m = svc();
    await note('a.md');
    await m.pickAndAdd(req({ label: 'S14' }));
    await note('b.md');
    await m.pickAndAdd(req({ label: 'v2.4', status: 'incoming', stagingDeployedOn: '2026-12-27' }));
    changed = [];
    return m;
  }

  it('incoming -> on staging moves the folder up (planned date kept) and releases the previous one on confirmation', async () => {
    const m = await seed();
    await expect(m.setStatus({ slug: 'demo', id: '2026-12-27_v2-4', status: 'on-staging' })).rejects.toThrow(/"S14" is on staging now/);
    const r = await m.setStatus({ slug: 'demo', id: '2026-12-27_v2-4', status: 'on-staging', confirmPrevious: true });
    expect(r).toMatchObject({ released: ['2026-12-20_S14'], release: { status: 'on-staging', folder: '2026-12-27_v2.4', location: 'release-notes/2026-12-27_v2.4', files: ['b.md'] } });
    expect(await exists(relDir('2026-12-27_v2.4/raw/b.md'))).toBe(true);
    expect(await exists(relDir('_incoming/2026-12-27_v2.4'))).toBe(false);
    expect((await manifest()).releases.map((x) => [x.id, x.status])).toEqual([['2026-12-20_S14', 'released'], ['2026-12-27_v2-4', 'on-staging']]);
    expect(changed).toEqual(['demo']);
  });

  it('an actual staging date renames the folder; the id stays (parents keep pointing at it)', async () => {
    const m = await seed();
    const r = await m.setStatus({ slug: 'demo', id: '2026-12-27_v2-4', status: 'on-staging', stagingDeployedOn: '2026-12-29', confirmPrevious: true });
    expect(r.release).toMatchObject({ id: '2026-12-27_v2-4', folder: '2026-12-29_v2.4', stagingDeployedOn: '2026-12-29' });
    expect(await exists(relDir('2026-12-29_v2.4/raw/b.md'))).toBe(true);
  });

  it('the moved folder gets a suffix when the top-level name is taken', async () => {
    const m = await seed();
    await fs.mkdir(relDir('2026-12-27_v2.4'));
    const r = await m.setStatus({ slug: 'demo', id: '2026-12-27_v2-4', status: 'on-staging', confirmPrevious: true });
    expect(r.release.folder).toBe('2026-12-27_v2.4-2');
    expect(await exists(relDir('2026-12-27_v2.4-2/raw/b.md'))).toBe(true);
  });

  it('allowed and refused transitions', async () => {
    const m = await seed();
    const set = (id: string, status: 'on-staging' | 'released' | 'rolled-back', o: object = {}) => m.setStatus({ slug: 'demo', id, status, ...o });
    await expect(set('2026-12-27_v2-4', 'released')).rejects.toThrow(/incoming cannot become released/);
    await expect(set('2026-12-27_v2-4', 'rolled-back')).rejects.toThrow(/incoming cannot become rolled-back/);
    await expect(set('2026-12-20_S14', 'on-staging', { stagingDeployedOn: '2026-12-21' })).resolves.toMatchObject({ released: [] }); // no change: same status
    await expect(set('2026-12-20_S14', 'released', { stagingDeployedOn: '2026-12-21' })).rejects.toThrow(/only when an incoming release/);
    expect((await set('2026-12-20_S14', 'rolled-back')).release.status).toBe('rolled-back');
    await expect(set('2026-12-20_S14', 'released')).rejects.toThrow(/rolled-back cannot become released/);
    expect((await set('2026-12-20_S14', 'on-staging')).release.status).toBe('on-staging'); // nothing else on staging: no confirmation
    expect((await set('2026-12-20_S14', 'released')).release.status).toBe('released');
    expect((await set('2026-12-20_S14', 'rolled-back')).release.status).toBe('rolled-back');
    await expect(set('nope', 'released')).rejects.toThrow(/No release "nope"/);
    await expect(set('2026-12-20_S14', 'on-staging', { stagingDeployedOn: '2026-13-01' })).rejects.toThrow(/valid YYYY-MM-DD/);
    // The folder of a released or rolled-back release stays at the top level.
    expect(await exists(relDir('2026-12-20_S14/raw/a.md'))).toBe(true);
  });

  it('a manifest write that fails moves the folder back to _incoming', async () => {
    await seed();
    await expect(failingSvc().setStatus({ slug: 'demo', id: '2026-12-27_v2-4', status: 'on-staging', confirmPrevious: true })).rejects.toThrow(/disk full/);
    expect(await exists(relDir('_incoming/2026-12-27_v2.4/raw/b.md'))).toBe(true);
    expect(await exists(relDir('2026-12-27_v2.4'))).toBe(false);
    expect((await manifest()).releases.map((x) => x.status)).toEqual(['on-staging', 'incoming']);
  });

  it('an incoming folder removed by hand: going on staging starts an empty folder', async () => {
    const m = await seed();
    await fs.rm(relDir('_incoming/2026-12-27_v2.4'), { recursive: true });
    const r = await m.setStatus({ slug: 'demo', id: '2026-12-27_v2-4', status: 'on-staging', confirmPrevious: true });
    expect(r.release.files).toEqual([]);
    expect(await exists(relDir('2026-12-27_v2.4'))).toBe(true);
  });

  it('list: newest staging date first, with location and files', async () => {
    const m = await seed();
    const l = await m.list('demo');
    expect(l.error).toBeNull();
    expect(l.releases.map((r) => [r.label, r.location, r.files])).toEqual([
      ['v2.4', 'release-notes/_incoming/2026-12-27_v2.4', ['b.md']],
      ['S14', 'release-notes/2026-12-20_S14', ['a.md']],
    ]);
    await fs.rm(relDir('manifest.yaml'));
    expect(await m.list('demo')).toEqual({ releases: [], error: null });
    await expect(m.list('other')).rejects.toThrow(/No project/);
  });

  it('changes of one project run one at a time', async () => {
    const m = await seed();
    const [a, b] = await Promise.allSettled([
      m.setStatus({ slug: 'demo', id: '2026-12-27_v2-4', status: 'on-staging', confirmPrevious: true }),
      m.setStatus({ slug: 'demo', id: '2026-12-20_S14', status: 'rolled-back' }),
    ]);
    expect(a.status).toBe('fulfilled');
    // The second change sees the first: S14 was released by it, and released -> rolled-back is allowed.
    expect(b.status).toBe('fulfilled');
    expect((await manifest()).releases.map((x) => [x.label, x.status])).toEqual([['S14', 'rolled-back'], ['v2.4', 'on-staging']]);
  });
});
