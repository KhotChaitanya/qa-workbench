import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore, PathError } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { SchemaVersionGate } from '../schemaVersionGate';
import { ProjectService, validateProject } from './projectService';

let tmp: string;
let root: string;
let outside: string;
let selected: string | null;
let changed: string[];
let gate: SchemaVersionGate;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-projects-')));
  root = path.join(tmp, 'data');
  outside = path.join(tmp, 'outside');
  await fs.mkdir(path.join(root, 'apps'), { recursive: true });
  await fs.writeFile(path.join(root, 'workbench.yaml'), 'schemaVersion: 1\nqaIdentity: { name: Chaitanya Khot, code: CK01 }\nblockedDomains: [www.demo.com, "*.prod.demo.test"]\nblockedPackages: [com.demo.shop]\n');
  await fs.mkdir(outside);
  selected = null;
  changed = [];
  gate = new SchemaVersionGate();
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const store = () => new FileStore(root, { gate });
const service = () =>
  new ProjectService(store, new ProjectQueue(), { get: async () => selected, set: async (s) => void (selected = s) }, (s) => void changed.push(s));

const webApp = (o: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  name: 'Demo Shop',
  slug: 'demo',
  platforms: ['web'],
  web: {
    baseUrls: { main: 'https://staging.demo.test/' },
    allowedDomains: ['staging.demo.test', '*.cdn.demo.test'],
    loginType: 'password',
    roles: ['admin', 'buyer'],
    loginCheckUrl: 'https://staging.demo.test/account',
    loggedInSelector: '[data-test=avatar]',
    exploreRole: 'buyer',
  },
  ...o,
});
const androidApp = () => ({
  schemaVersion: 1,
  name: 'Demo Android',
  slug: 'demo-android',
  platforms: ['android'],
  android: { packageName: 'com.demo.shop.staging', stagingCheck: { versionNamePattern: '-staging$' } },
});

async function tree(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const rel = path.relative(base, p).split(path.sep).join('/');
    if (e.isDirectory()) out.push(`${rel}/`, ...(await tree(p, base)));
    else out.push(rel);
  }
  return out.sort();
}

describe('validateProject', () => {
  it('accepts a web and an android project', () => {
    expect(validateProject(webApp()).ok).toBe(true);
    expect(validateProject(androidApp()).ok).toBe(true);
  });

  it('reports schema errors: slug format, no platform, missing web section', () => {
    const r = validateProject({ ...webApp(), slug: 'Demo Shop', platforms: [] });
    expect(r.ok).toBe(false);
    const paths = !r.ok ? r.errors.map((e) => e.path) : [];
    expect(paths).toContain('/slug');
    expect(paths).toContain('/platforms');
    const noWeb = validateProject({ schemaVersion: 1, name: 'x', slug: 'x', platforms: ['web'] });
    expect(!noWeb.ok && noWeb.errors.some((e) => e.message.includes('"web"'))).toBe(true);
  });

  it('blocks a base URL or login check URL whose host is not an allowed domain (FR-01 edge case)', () => {
    const app = webApp();
    app.web.baseUrls = { main: 'https://staging.demo.test/', admin: 'https://www.demo.com/' } as never;
    app.web.loginCheckUrl = 'https://prod.demo.com/me';
    const r = validateProject(app);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toEqual([
      { path: '/web/baseUrls/admin', message: 'host "www.demo.com" is not in the allowed domains' },
      { path: '/web/loginCheckUrl', message: 'host "prod.demo.com" is not in the allowed domains' },
    ]);
  });

  it('a wildcard allows sub-domains but not the bare domain or look-alikes', () => {
    const ok = (u: string) => validateProject({ ...webApp(), web: { ...webApp().web, baseUrls: { main: u } } }).ok;
    expect(ok('https://img.cdn.demo.test/')).toBe(true);
    expect(ok('https://cdn.demo.test/')).toBe(false);
    expect(ok('https://evilcdn.demo.test/')).toBe(false);
    expect(ok('https://STAGING.demo.test./')).toBe(true); // canonical form
  });

  it('a password login needs the login check fields; a custom login does not', () => {
    const w = webApp().web as Record<string, unknown>;
    delete w['loginCheckUrl'];
    expect(validateProject({ ...webApp(), web: w }).ok).toBe(false);
    expect(validateProject({ ...webApp(), web: { ...w, loginType: 'custom' } }).ok).toBe(true);
  });
});

describe('ProjectService.create', () => {
  it('creates the project from the template: app.yaml, empty manifests and folders (FR-01 AC1)', async () => {
    const r = await service().create(webApp());
    expect(r).toMatchObject({ ok: true, slug: 'demo' });
    expect(await tree(path.join(root, 'apps', 'demo'))).toEqual([
      'accounts.yaml', 'app.yaml', 'bugs-local.yaml',
      'docs/', 'docs/frs/', 'docs/frs/manifest.yaml', 'docs/prd/', 'docs/prd/manifest.yaml',
      'knowledge/', 'proposals/',
      'release-notes/', 'release-notes/_incoming/', 'release-notes/manifest.yaml',
      'sheets/', 'sheets/bugs/', 'sheets/bugs/columns.yaml', 'sheets/bugs/manifest.yaml',
      'sheets/test-cases/', 'sheets/test-cases/columns.yaml', 'sheets/test-cases/manifest.yaml',
      'test-cases/', 'tests/',
    ]);
    // Every template file is a valid data file of its kind.
    const s = store();
    expect((await s.readData('docManifest', 'apps/demo/sheets/bugs/manifest.yaml')).docType).toBe('bug-sheet');
    expect((await s.readData('accounts', 'apps/demo/accounts.yaml')).accounts).toEqual([]);
    expect((await s.readData('app', 'apps/demo/app.yaml')).archived).toBe(false);
    expect(await fs.readdir(path.join(root, 'apps'))).toEqual(['demo']); // no staging folder left
    expect(changed).toEqual(['demo']);
  });

  it('refuses a slug that exists, even as a folder without app.yaml (FR-01 edge case)', async () => {
    await service().create(webApp());
    expect(await service().create({ ...webApp(), name: 'Other' })).toEqual({ ok: false, errors: [{ path: '/slug', message: 'A project with this slug exists.' }] });
    await fs.mkdir(path.join(root, 'apps', 'leftover'));
    expect(await service().create({ ...webApp(), slug: 'leftover' })).toMatchObject({ ok: false });
    expect(await fs.readdir(path.join(root, 'apps', 'leftover'))).toEqual([]); // untouched
  });

  it('two creates of the same slug at once: exactly one wins', async () => {
    const svc = service();
    const rs = await Promise.all([svc.create(webApp()), svc.create({ ...webApp(), name: 'Second' })]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect((await store().readData('app', 'apps/demo/app.yaml')).name).toBe('Demo Shop');
  });

  it('an invalid project writes nothing', async () => {
    const r = await service().create({ ...webApp(), web: { ...webApp().web, baseUrls: { main: 'https://prod.demo.com/' } } });
    expect(r.ok).toBe(false);
    expect(await fs.readdir(path.join(root, 'apps'))).toEqual([]);
  });

  it('ignores an archived flag on create', async () => {
    await service().create({ ...webApp(), archived: true });
    expect((await store().readData('app', 'apps/demo/app.yaml')).archived).toBe(false);
  });

  it('a failure half-way leaves no staging folder and no project', async () => {
    const s = store();
    const broken = Object.assign(Object.create(Object.getPrototypeOf(s) as object) as FileStore, s);
    broken.renameDir = () => Promise.reject(new Error('disk full'));
    const svc = new ProjectService(() => broken, new ProjectQueue(), { get: async () => null, set: async () => undefined });
    await expect(svc.create(webApp())).rejects.toThrow('disk full');
    expect(await fs.readdir(path.join(root, 'apps'))).toEqual([]);
  });

  it('refuses to create when apps/ is a symlink out of the data folder', async () => {
    await fs.rm(path.join(root, 'apps'), { recursive: true });
    await fs.symlink(outside, path.join(root, 'apps'));
    await expect(service().create(webApp())).rejects.toThrow(PathError);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('nothing is written in read-only mode (newer data)', async () => {
    gate.report('apps/x/app.yaml', 2);
    await expect(service().create(webApp())).rejects.toThrow();
    expect(await fs.readdir(path.join(root, 'apps'))).toEqual([]);
  });
});

describe('ProjectService.list / get / update / archive / select', () => {
  it('lists projects sorted by name, with folders it cannot use reported, and skips staging and symlinked folders', async () => {
    const svc = service();
    await svc.create(webApp());
    await svc.create(androidApp());
    await fs.mkdir(path.join(root, 'apps', 'broken'));
    await fs.writeFile(path.join(root, 'apps', 'broken', 'app.yaml'), 'name: [');
    await fs.mkdir(path.join(root, 'apps', 'moved'));
    await fs.writeFile(path.join(root, 'apps', 'moved', 'app.yaml'), (await fs.readFile(path.join(root, 'apps', 'demo', 'app.yaml'), 'utf8')));
    await fs.mkdir(path.join(root, 'apps', 'empty'));
    await fs.mkdir(path.join(root, 'apps', '.new-abc'));
    await fs.cp(path.join(root, 'apps', 'demo'), path.join(outside, 'linked'), { recursive: true });
    await fs.symlink(path.join(outside, 'linked'), path.join(root, 'apps', 'linked'));
    const r = await svc.list();
    expect(r.projects).toEqual([
      { slug: 'demo-android', name: 'Demo Android', platforms: ['android'], archived: false },
      { slug: 'demo', name: 'Demo Shop', platforms: ['web'], archived: false },
    ]);
    expect(r.problems.map((p) => p.slug)).toEqual(['broken', 'empty', 'moved']);
    expect(r.problems.find((p) => p.slug === 'moved')?.error).toContain('folder is "moved"');
    expect(r.problems.find((p) => p.slug === 'empty')?.error).toBe('app.yaml is missing');
  });

  it('edits keep the slug and the archived flag, and refuse a stale hash', async () => {
    const svc = service();
    await svc.create(webApp());
    const { app, hash } = await svc.get('demo');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    const r = await svc.update('demo', { ...app, name: 'Demo Shop 2', archived: true }, hash);
    expect(r.ok).toBe(true);
    const saved = await store().readData('app', 'apps/demo/app.yaml');
    expect(saved.name).toBe('Demo Shop 2');
    expect(saved.archived).toBe(false); // archiving has its own call
    // The old hash is now stale (another window saved meanwhile).
    const stale = await svc.update('demo', { ...app, name: 'Lost update' }, hash);
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.errors[0]?.message).toContain('changed since you opened it');
    expect(await svc.update('demo', { ...app, slug: 'other' }, r.ok ? r.hash : '')).toEqual({ ok: false, errors: [{ path: '/slug', message: 'The slug of an existing project cannot be changed.' }] });
    expect((await svc.update('nope', { ...app, slug: 'nope' }, hash)).ok).toBe(false);
  });

  it('archive hides nothing on disk, clears the selection, and can be undone (US-PM-03)', async () => {
    const svc = service();
    await svc.create(webApp());
    await svc.select('demo');
    expect((await svc.list()).selected).toBe('demo');
    await svc.setArchived('demo', true);
    const r = await svc.list();
    expect(r.projects[0]?.archived).toBe(true);
    expect(r.selected).toBeNull();
    expect(selected).toBeNull();
    expect(await fs.readdir(path.join(root, 'apps', 'demo'))).toContain('app.yaml');
    await expect(svc.select('demo')).rejects.toThrow('archived');
    await svc.setArchived('demo', false);
    await svc.select('demo');
    expect((await svc.list()).selected).toBe('demo');
  });

  it('select refuses an unknown project; a remembered project that disappeared reads as none', async () => {
    const svc = service();
    await expect(svc.select('ghost')).rejects.toThrow('does not exist');
    selected = 'ghost';
    expect((await svc.list()).selected).toBeNull();
    await svc.select(null);
    expect(selected).toBeNull();
  });
});

describe('FileStore folder helpers', () => {
  it('renameDir refuses an existing target and a symlinked source', async () => {
    const s = store();
    await s.ensureDir('apps/a');
    await s.ensureDir('apps/b');
    await expect(s.renameDir('apps/a', 'apps/b')).rejects.toThrow('already exists');
    await fs.symlink(outside, path.join(root, 'apps', 'link'));
    await expect(s.renameDir('apps/link', 'apps/c')).rejects.toThrow('symlink');
  });

  it('ensureDir and removeDir refuse paths through a symlink; removeDir never deletes the root', async () => {
    const s = store();
    await fs.symlink(outside, path.join(root, 'apps', 'link'));
    await expect(s.ensureDir('apps/link/x')).rejects.toThrow(PathError);
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'x');
    await expect(s.removeDir('apps/link')).rejects.toThrow('symlink');
    await expect(s.removeDir('.')).rejects.toThrow('data folder');
    expect(await fs.readdir(outside)).toEqual(['keep.txt']);
  });

  it('removeDir removes a link inside the folder without following it', async () => {
    const s = store();
    await s.ensureDir('apps/.new-x');
    await fs.writeFile(path.join(outside, 'keep.txt'), 'x');
    await fs.symlink(outside, path.join(root, 'apps', '.new-x', 'escape'));
    await s.removeDir('apps/.new-x');
    expect(await fs.readdir(path.join(root, 'apps'))).toEqual([]);
    expect(await fs.readdir(outside)).toEqual(['keep.txt']);
  });

  it('listDirs lists real folders only and is empty for a missing folder', async () => {
    const s = store();
    await s.ensureDir('apps/b');
    await s.ensureDir('apps/a');
    await fs.writeFile(path.join(root, 'apps', 'file'), 'x');
    await fs.symlink(outside, path.join(root, 'apps', 'link'));
    expect(await s.listDirs('apps')).toEqual(['a', 'b']);
    expect(await s.listDirs('runs')).toEqual([]);
  });
});
