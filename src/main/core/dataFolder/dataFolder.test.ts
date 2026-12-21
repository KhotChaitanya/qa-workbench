import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DataFolderService } from './dataFolder';
import { ReadOnlyError } from '../schemaVersionGate';

let tmp: string;
let home: string;
let svc: DataFolderService;
const identity = { name: 'Asha', code: 'AS' };

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-df-')));
  home = path.join(tmp, 'home');
  await fs.mkdir(path.join(home, 'Library', 'Application Support', 'QA Workbench'), { recursive: true });
  await fs.mkdir(path.join(tmp, 'app'), { recursive: true });
  svc = new DataFolderService({
    platform: process.platform, home, env: {},
    userData: path.join(home, 'Library', 'Application Support', 'QA Workbench'), appDir: path.join(tmp, 'app'),
  });
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

describe('first start', () => {
  it('reports "not set up" with the default folder', async () => {
    const s = await svc.status();
    expect(s).toMatchObject({ dataRoot: null, initialized: false, error: null, defaultDataRoot: path.join(home, 'QA-Workbench') });
  });
  it('creates the default data folder, workbench.yaml, subfolders and app config', async () => {
    const s = await svc.initialize(svc.defaultDataRoot, identity);
    expect(s).toMatchObject({ initialized: true, qaIdentity: identity, error: null, warnings: [], readOnly: null });
    const root = svc.defaultDataRoot;
    expect((await fs.readdir(root)).sort()).toEqual(['.jobs', 'apps', 'backups', 'runs', 'workbench.yaml']);
    expect(await fs.readFile(path.join(root, 'workbench.yaml'), 'utf8')).toContain('code: AS');
    expect(JSON.parse(await fs.readFile(path.join(home, 'Library', 'Application Support', 'QA Workbench', 'config.json'), 'utf8'))).toEqual({ schemaVersion: 1, dataRoot: root });
  });
  it('needs the QA identity for a new folder and validates it', async () => {
    await expect(svc.initialize(svc.defaultDataRoot)).rejects.toThrow(/name and short code/);
    await expect(svc.initialize(svc.defaultDataRoot, { name: 'Asha', code: 'A!' })).rejects.toThrow(/qaIdentity\/code/);
    expect((await svc.status()).dataRoot).toBeNull();
  });
});

describe('existing data folders', () => {
  it('adopts an existing data folder and keeps its identity', async () => {
    const other = path.join(tmp, 'shared', 'QA');
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, 'workbench.yaml'), 'schemaVersion: 1\nqaIdentity: {name: Ravi, code: RV}\n');
    const s = await svc.initialize(other, identity);
    expect(s.qaIdentity).toEqual({ name: 'Ravi', code: 'RV' });
    expect(s.dataRoot).toBe(other);
  });
  it('refuses to adopt an invalid workbench.yaml and leaves the config unset', async () => {
    const other = path.join(tmp, 'bad');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'workbench.yaml'), 'schemaVersion: 1\nqaIdentity: {name: Ravi}\n');
    await expect(svc.initialize(other)).rejects.toThrow(/workbench.yaml/);
    expect((await svc.status()).dataRoot).toBeNull();
  });
  it('reports a configured data folder that has disappeared', async () => {
    await svc.initialize(svc.defaultDataRoot, identity);
    await fs.rm(svc.defaultDataRoot, { recursive: true });
    const s = await svc.status();
    expect(s.initialized).toBe(false);
    expect(s.error).toMatch(/missing or not set up/);
  });
});

describe('folder rules', () => {
  it('accepts missing and empty folders (OS clutter ignored)', async () => {
    const empty = path.join(tmp, 'empty');
    await fs.mkdir(empty);
    await fs.writeFile(path.join(empty, '.DS_Store'), '');
    expect(await svc.checkCandidate(empty)).toEqual({ ok: true, state: 'empty' });
    expect(await svc.checkCandidate(path.join(tmp, 'nope', 'deeper'))).toEqual({ ok: true, state: 'missing' });
  });
  it.each([
    ['relative path', () => 'QA-Workbench', /absolute/],
    ['file-system root', () => path.parse(tmp).root, /root of a drive/],
    ['home folder itself', () => home, /home folder itself/],
    ['folder containing home', () => tmp, /cannot contain your home/],
    ['inside userData', () => path.join(home, 'Library', 'Application Support', 'QA Workbench', 'data'), /private folder/],
    ['inside the app folder', () => path.join(tmp, 'app', 'data'), /app folder/],
  ])('refuses %s', async (_label, dir, reason) => {
    const r = await svc.checkCandidate(dir());
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(reason);
  });
  it('refuses a non-empty foreign folder and a file', async () => {
    const foreign = path.join(tmp, 'projects');
    await fs.mkdir(foreign);
    await fs.writeFile(path.join(foreign, 'notes.txt'), 'x');
    expect(await svc.checkCandidate(foreign)).toMatchObject({ ok: false, reason: expect.stringMatching(/not empty/) });
    expect(await svc.checkCandidate(path.join(foreign, 'notes.txt'))).toMatchObject({ ok: false, reason: expect.stringMatching(/file/) });
    await expect(svc.initialize(foreign, identity)).rejects.toThrow(/not empty/);
  });
  it('sees through symlinks to the home folder', async () => {
    const link = path.join(tmp, 'home-link');
    await fs.symlink(home, link, 'dir');
    expect(await svc.checkCandidate(link)).toMatchObject({ ok: false, reason: expect.stringMatching(/home folder itself/) });
  });
});

describe('warnings', () => {
  it('reports stray CLAUDE.md files above and in the data folder', async () => {
    await svc.initialize(svc.defaultDataRoot, identity);
    await fs.writeFile(path.join(home, 'CLAUDE.md'), '# stray');
    await fs.writeFile(path.join(svc.defaultDataRoot, '.jobs', 'CLAUDE.local.md'), '# stray');
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(path.join(home, '.claude', 'CLAUDE.md'), '# personal');
    const w = (await svc.status()).warnings;
    expect(w).toEqual([
      { kind: 'claude-md', path: path.join(svc.defaultDataRoot, '.jobs', 'CLAUDE.local.md') },
      { kind: 'claude-md', path: path.join(home, 'CLAUDE.md') },
    ]);
  });
  it.runIf(process.platform === 'darwin')('reports a data folder inside cloud storage (macOS layout)', async () => {
    const root = path.join(home, 'Library', 'CloudStorage', 'OneDrive-Contoso', 'QA');
    await svc.initialize(root, identity);
    expect((await svc.status()).warnings).toContainEqual({ kind: 'synced-folder', provider: 'OneDrive' });
  });
});

describe('data from a newer app (C-04)', () => {
  const newerYaml = 'schemaVersion: 2\nqaIdentity: {name: Ravi, code: RV}\nfutureSetting: true\n';
  const config = () => path.join(home, 'Library', 'Application Support', 'QA Workbench', 'config.json');

  it('a newer workbench.yaml opens read-only with the identity it still carries', async () => {
    await svc.initialize(svc.defaultDataRoot, identity);
    await fs.writeFile(path.join(svc.defaultDataRoot, 'workbench.yaml'), newerYaml);
    const s = await svc.status();
    expect(s).toMatchObject({ initialized: true, error: null, qaIdentity: { name: 'Ravi', code: 'RV' }, readOnly: { supportedVersion: 1, files: [{ relPath: 'workbench.yaml', found: 2 }] } });
    await expect(svc.store(svc.defaultDataRoot).writeAtomic('apps/x.txt', 'x')).rejects.toThrow(ReadOnlyError);
    expect(await fs.readFile(path.join(svc.defaultDataRoot, 'workbench.yaml'), 'utf8')).toBe(newerYaml);
  });
  it('a newer file found later (any store on the data folder) makes the status read-only', async () => {
    await svc.initialize(svc.defaultDataRoot, identity);
    await fs.mkdir(path.join(svc.defaultDataRoot, 'apps', 'demo'));
    await fs.writeFile(path.join(svc.defaultDataRoot, 'apps', 'demo', 'app.yaml'), 'schemaVersion: 3\n');
    await svc.store(svc.defaultDataRoot).readData('app', 'apps/demo/app.yaml').catch(() => undefined);
    expect((await svc.status()).readOnly?.files).toEqual([{ relPath: 'apps/demo/app.yaml', found: 3 }]);
  });
  it('adopting a newer data folder writes nothing into it', async () => {
    const other = path.join(tmp, 'newer');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'workbench.yaml'), newerYaml);
    const s = await svc.initialize(other);
    expect(s.readOnly?.files).toEqual([{ relPath: 'workbench.yaml', found: 2 }]);
    expect(await fs.readdir(other)).toEqual(['workbench.yaml']);
  });
  it('switching to a current-format folder clears read-only', async () => {
    const other = path.join(tmp, 'newer');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'workbench.yaml'), newerYaml);
    await svc.initialize(other);
    expect((await svc.initialize(svc.defaultDataRoot, identity)).readOnly).toBeNull();
  });
  it('app settings from a newer app are reported and never overwritten', async () => {
    const newerConfig = JSON.stringify({ schemaVersion: 2, dataRoot: '/x', more: 1 });
    await fs.writeFile(config(), newerConfig);
    expect((await svc.status()).error).toMatch(/App settings were saved by a newer QA Workbench/);
    await expect(svc.initialize(svc.defaultDataRoot, identity)).rejects.toThrow(ReadOnlyError);
    expect(await fs.readFile(config(), 'utf8')).toBe(newerConfig);
  });
});
