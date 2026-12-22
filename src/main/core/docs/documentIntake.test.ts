import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SchemaVersionGate } from '../schemaVersionGate';
import { DocumentIntake, IntakeError, safeFileName } from './documentIntake';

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
let gate: SchemaVersionGate;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-intake-')));
  root = path.join(tmp, 'data');
  outside = path.join(tmp, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  gate = new SchemaVersionGate();
  await new FileStore(root).writeData('app', 'apps/demo/app.yaml', APP as never);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function intake(picked: string | null, o: { maxBytes?: number } = {}) {
  const asked: { title: string; extensions: readonly string[] }[] = [];
  const svc = new DocumentIntake(() => new FileStore(root, { gate }), async (x) => (asked.push(x), picked), o);
  return { svc, asked };
}
async function file(name: string, content: string | Buffer = 'hello') {
  const p = path.join(outside, name);
  await fs.writeFile(p, content);
  return p;
}

describe('DocumentIntake', () => {
  it('copies the picked file into <type>/<folder>/raw/ and reports its hash', async () => {
    const src = await file('Login PRD.pdf', 'PDF-1.7 bytes');
    const { svc, asked } = intake(src);
    const r = await svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'login' });
    expect(asked).toEqual([{ title: 'Choose a PRD to upload', extensions: ['pdf', 'docx', 'md', 'txt'] }]);
    expect(r).toEqual({
      cancelled: false,
      file: { relPath: 'apps/demo/docs/prd/login/raw/Login PRD.pdf', name: 'Login PRD.pdf', size: 13, sha256: createHash('sha256').update('PDF-1.7 bytes').digest('hex') },
    });
    expect(await fs.readFile(path.join(root, 'apps/demo/docs/prd/login/raw/Login PRD.pdf'), 'utf8')).toBe('PDF-1.7 bytes');
  });

  it('sheets go to sheets/<kind> and accept only xlsx/csv', async () => {
    const { svc, asked } = intake(await file('cases.CSV', 'id,title'));
    const r = await svc.pickAndCopy({ slug: 'demo', docType: 'test-case-sheet', folder: 'v2.3' });
    expect(r).toMatchObject({ file: { relPath: 'apps/demo/sheets/test-cases/v2.3/raw/cases.csv' } });
    expect(asked[0]!.extensions).toEqual(['xlsx', 'csv']);
    await expect(intake(await file('cases.pdf')).svc.pickAndCopy({ slug: 'demo', docType: 'bug-sheet', folder: 'x' })).rejects.toThrow(/must be \.xlsx, \.csv/);
  });

  it('a cancelled dialog writes nothing', async () => {
    expect(await intake(null).svc.pickAndCopy({ slug: 'demo', docType: 'frs', folder: 'login' })).toEqual({ cancelled: true });
    await expect(fs.stat(path.join(root, 'apps/demo/docs'))).rejects.toThrow();
  });

  it('refuses a bad slug, an unknown project and bad folder names before opening the dialog', async () => {
    const { svc, asked } = intake(await file('a.pdf'));
    await expect(svc.pickAndCopy({ slug: '../x', docType: 'prd', folder: 'login' })).rejects.toThrow(/slug/);
    await expect(svc.pickAndCopy({ slug: 'nope', docType: 'prd', folder: 'login' })).rejects.toThrow(IntakeError);
    for (const folder of ['..', '../x', 'a/b', '.hidden', '', 'a..b', 'x'.repeat(65)]) await expect(svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder }), folder).rejects.toThrow(IntakeError);
    await expect(svc.pickAndCopy({ slug: 'demo', docType: 'nope' as never, folder: 'login' })).rejects.toThrow(/Unknown document type/);
    expect(asked).toHaveLength(0);
  });

  it('refuses folders, empty files and files over the size limit (also if they grow)', async () => {
    const dir = path.join(outside, 'folder.pdf');
    await fs.mkdir(dir);
    await expect(intake(dir).svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'a' })).rejects.toThrow(/not a folder/);
    await expect(intake(await file('empty.md', '')).svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'a' })).rejects.toThrow(/empty/);
    await expect(intake(await file('big.md', 'x'.repeat(11)), { maxBytes: 10 }).svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'a' })).rejects.toThrow(/larger than/);
    // stat says small, the read finds more: refused, not truncated
    const grown = await file('grown.md', 'x'.repeat(20));
    const svc = new DocumentIntake(() => new FileStore(root), async () => grown, {
      maxBytes: 10,
      fs: { realpath: fs.realpath, open: fs.open, stat: (async (p: string) => Object.assign(await fs.stat(p), { size: 5 })) as typeof fs.stat },
    });
    await expect(svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'a' })).rejects.toThrow(/larger than/);
    await expect(fs.stat(path.join(root, 'apps/demo/docs/prd/a/raw'))).rejects.toThrow();
  });

  it('follows a picked symlink to a real file, but a symlinked target folder is refused', async () => {
    const real = await file('real.md', 'content');
    const link = path.join(outside, 'link.md');
    await fs.symlink(real, link);
    const r = await intake(link).svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'a' });
    expect(r).toMatchObject({ file: { name: 'link.md', size: 7 } });
    // apps/demo/docs/frs -> outside: the write must not leave the data folder
    await fs.mkdir(path.join(root, 'apps/demo/docs'), { recursive: true });
    await fs.symlink(outside, path.join(root, 'apps/demo/docs/frs'));
    await expect(intake(real).svc.pickAndCopy({ slug: 'demo', docType: 'frs', folder: 'a' })).rejects.toThrow(/outside the data folder/);
    await expect(fs.stat(path.join(outside, 'a'))).rejects.toThrow();
  });

  it('never overwrites: same name gets (2), (3)', async () => {
    const src = await file('spec.md', 'v1');
    const { svc } = intake(src);
    const names = [];
    for (let i = 0; i < 3; i++) names.push(((await svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'a' })) as { file: { name: string } }).file.name);
    expect(names).toEqual(['spec.md', 'spec (2).md', 'spec (3).md']);
  });

  it('is refused in read-only mode (data from a newer app)', async () => {
    gate.report('apps/demo/app.yaml', 99);
    await expect(intake(await file('a.md')).svc.pickAndCopy({ slug: 'demo', docType: 'prd', folder: 'a' })).rejects.toThrow();
    await expect(fs.stat(path.join(root, 'apps/demo/docs'))).rejects.toThrow();
  });
});

describe('safeFileName', () => {
  it('keeps ordinary names', () => {
    expect(safeFileName('Login PRD v2.pdf', 'pdf')).toBe('Login PRD v2.pdf');
    expect(safeFileName('लॉगिन.md', 'md')).toBe('लॉगिन.md');
  });
  it('replaces separators, reserved and control characters; trims dots and spaces', () => {
    expect(safeFileName('a:b*c?"<>|\\d\u0001.md', 'md')).toBe('a_b_c______d_.md');
    expect(safeFileName('...hidden.md', 'md')).toBe('hidden.md');
    expect(safeFileName('name. .md', 'md')).toBe('name.md');
  });
  it('guards Windows device names and empty stems; bounds length', () => {
    expect(safeFileName('CON.txt', 'txt')).toBe('_CON.txt');
    expect(safeFileName('lpt1.md', 'md')).toBe('_lpt1.md');
    expect(safeFileName('.md', 'md')).toBe('_document.md');
    expect(safeFileName(`${'x'.repeat(300)}.pdf`, 'pdf')).toBe(`${'x'.repeat(120)}.pdf`);
  });
});
