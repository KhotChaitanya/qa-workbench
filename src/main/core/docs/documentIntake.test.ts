import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { SchemaVersionGate } from '../schemaVersionGate';
import { checkContent, DocumentIntake, entryIdBase, IntakeError, safeFileName, type UploadRequest } from './documentIntake';

const APP = {
  schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web'],
  web: {
    baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com'],
    loginType: 'password', roles: ['viewer'], loginCheckUrl: 'https://staging.demo.example.com/me', loggedInSelector: '#avatar', exploreRole: 'viewer',
  },
} as const;

const PDF = '%PDF-1.7\nbody\n%%EOF';
/** Minimal bytes that pass the .docx/.xlsx check: zip signature and the package's content-types part name. */
const OOXML = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('....[Content_Types].xml....')]);
const NOW = new Date('2026-12-22T09:30:00.000Z');

let tmp: string;
let root: string;
let outside: string;
let gate: SchemaVersionGate;
let changed: string[];

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-intake-')));
  root = path.join(tmp, 'data');
  outside = path.join(tmp, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  gate = new SchemaVersionGate();
  changed = [];
  const s = new FileStore(root);
  await s.writeData('workbench', 'workbench.yaml', { schemaVersion: 1, qaIdentity: { name: 'Chaitanya Khot', code: 'CK01' } });
  await s.writeData('app', 'apps/demo/app.yaml', APP as never);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function intake(picked: string | null | (() => string | null), o: { maxBytes?: number; fs?: never } = {}) {
  const asked: { title: string; extensions: readonly string[] }[] = [];
  const pick = async (x: { title: string; extensions: readonly string[] }) => (asked.push(x), typeof picked === 'function' ? picked() : picked);
  const svc = new DocumentIntake(() => new FileStore(root, { gate }), pick, new ProjectQueue(), (s) => void changed.push(s), { ...o, now: () => NOW });
  return { svc, asked };
}
async function file(name: string, content: string | Buffer = 'hello') {
  const p = path.join(outside, name);
  await fs.writeFile(p, content);
  return p;
}
const up = (o: Partial<UploadRequest> = {}): UploadRequest => ({ slug: 'demo', docType: 'prd', makeCurrent: true, ...o });
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const manifest = async (rel: string) => new FileStore(root).readData('docManifest', `apps/demo/${rel}/manifest.yaml`);

describe('upload and manifest (FR-02 US-DI-01)', () => {
  it('stores the file in <type>/<id>/raw/ and records a manifest entry (AC1, AC2)', async () => {
    const { svc, asked } = intake(await file('Login PRD.pdf', PDF));
    const r = await svc.pickAndUpload(up({ title: ' Login PRD ', module: 'Checkout & Payments', version: '2.3', date: '2026-12-01' }));
    expect(asked).toEqual([{ title: 'Choose a PRD to upload', extensions: ['pdf', 'docx', 'md', 'txt'] }]);
    const entry = {
      id: 'prd-checkout-payments-v2-3', title: 'Login PRD', module: 'Checkout & Payments', version: '2.3', date: '2026-12-01', status: 'current',
      files: ['docs/prd/prd-checkout-payments-v2-3/raw/Login PRD.pdf'], hash: sha(PDF), uploadedBy: 'Chaitanya Khot (CK01)', uploadedAt: '2026-12-22T09:30:00.000Z',
    };
    expect(r).toEqual({ cancelled: false, entry, superseded: [] });
    expect(await fs.readFile(path.join(root, 'apps/demo/docs/prd/prd-checkout-payments-v2-3/raw/Login PRD.pdf'), 'utf8')).toBe(PDF);
    expect(await manifest('docs/prd')).toEqual({ schemaVersion: 1, docType: 'prd', entries: [entry] });
    expect(changed).toEqual(['demo']);
  });

  it('defaults: title from the file name, today as the date; no module or version', async () => {
    const r = await intake(await file('notes.md', '# notes')).svc.pickAndUpload(up({ docType: 'frs' }));
    expect(r).toMatchObject({ entry: { id: 'frs', title: 'notes', date: '2026-12-22', files: ['docs/frs/frs/raw/notes.md'] } });
    expect(r).not.toHaveProperty('entry.module');
  });

  it('making a document current supersedes the current one of the same module only (AC3, AC5)', async () => {
    const files = [await file('a.md', 'login v1'), await file('b.md', 'checkout v1'), await file('c.md', 'login v2'), await file('d.md', 'login old')];
    let i = 0;
    const { svc } = intake(() => files[i++] ?? null);
    await svc.pickAndUpload(up({ module: 'Login', version: '1' }));
    await svc.pickAndUpload(up({ module: 'Checkout', version: '1' }));
    const r = await svc.pickAndUpload(up({ module: 'login', version: '2' })); // module match ignores case
    expect(r).toMatchObject({ entry: { id: 'prd-login-v2', status: 'current', supersedes: 'prd-login-v1' }, superseded: ['prd-login-v1'] });
    const old = await svc.pickAndUpload(up({ module: 'Login', version: '0.9', makeCurrent: false }));
    expect(old).toMatchObject({ entry: { status: 'superseded' }, superseded: [] });
    expect((await manifest('docs/prd')).entries.map((e) => `${e.id}:${e.status}`)).toEqual(['prd-login-v1:superseded', 'prd-checkout-v1:current', 'prd-login-v2:current', 'prd-login-v0-9:superseded']);
  });

  it('setCurrent switches the current document of a module back (AC4: explicitly selected)', async () => {
    const files = [await file('a.md', 'one'), await file('b.md', 'two')];
    let i = 0;
    const { svc } = intake(() => files[i++] ?? null);
    await svc.pickAndUpload(up({ module: 'Login', version: '1' }));
    await svc.pickAndUpload(up({ module: 'Login', version: '2' }));
    expect(await svc.setCurrent('demo', 'prd', 'prd-login-v1')).toEqual({ superseded: ['prd-login-v2'] });
    expect((await manifest('docs/prd')).entries.map((e) => e.status)).toEqual(['current', 'superseded']);
    expect(await svc.setCurrent('demo', 'prd', 'prd-login-v1')).toEqual({ superseded: [] }); // already current: no write
    await expect(svc.setCurrent('demo', 'prd', 'nope')).rejects.toThrow(IntakeError);
  });

  it('setCurrent leaves the current documents of other modules alone (AC5)', async () => {
    const files = [await file('a.md', 'login 1'), await file('b.md', 'login 2'), await file('c.md', 'checkout 1')];
    let i = 0;
    const { svc } = intake(() => files[i++] ?? null);
    await svc.pickAndUpload(up({ module: 'Login', version: '1' }));
    await svc.pickAndUpload(up({ module: 'Login', version: '2' }));
    await svc.pickAndUpload(up({ module: 'Checkout', version: '1' }));
    expect(await svc.setCurrent('demo', 'prd', 'prd-login-v1')).toEqual({ superseded: ['prd-login-v2'] });
    expect((await manifest('docs/prd')).entries.map((e) => `${e.id}:${e.status}`)).toEqual(['prd-login-v1:current', 'prd-login-v2:superseded', 'prd-checkout-v1:current']);
  });

  it('the same file twice is refused: "Already uploaded as <id>", nothing written (edge case)', async () => {
    const src = await file('spec.md', 'same bytes');
    const { svc } = intake(src);
    await svc.pickAndUpload(up({ module: 'A' }));
    await expect(svc.pickAndUpload(up({ module: 'B' }))).rejects.toThrow('Already uploaded as prd-a ("spec").');
    expect(await fs.readdir(path.join(root, 'apps/demo/docs/prd'))).toEqual(['manifest.yaml', 'prd-a']);
  });

  it('ids stay unique: same module/version again, or a leftover folder on disk', async () => {
    const files = [await file('a.md', '1'), await file('b.md', '2'), await file('c.md', '3')];
    let i = 0;
    const { svc } = intake(() => files[i++] ?? null);
    await fs.mkdir(path.join(root, 'apps/demo/docs/prd/prd-x-v1'), { recursive: true }); // not in the manifest
    const ids = [];
    for (let k = 0; k < 3; k++) ids.push(((await svc.pickAndUpload(up({ module: 'X', version: '1' }))) as { entry: { id: string } }).entry.id);
    expect(ids).toEqual(['prd-x-v1-2', 'prd-x-v1-3', 'prd-x-v1-4']);
  });

  it('sheets go to sheets/<kind>/ and accept only xlsx/csv', async () => {
    const r = await intake(await file('cases.csv', 'id,title\n1,a')).svc.pickAndUpload(up({ docType: 'test-case-sheet', version: '2.3' }));
    expect(r).toMatchObject({ entry: { id: 'test-case-sheet-v2-3', files: ['sheets/test-cases/test-case-sheet-v2-3/raw/cases.csv'] } });
    expect((await manifest('sheets/test-cases')).docType).toBe('test-case-sheet');
    await expect(intake(await file('cases.pdf', PDF)).svc.pickAndUpload(up({ docType: 'bug-sheet' }))).rejects.toThrow(/must be \.xlsx, \.csv/);
    expect(await intake(await file('bugs.xlsx', OOXML)).svc.pickAndUpload(up({ docType: 'bug-sheet' }))).toMatchObject({ entry: { id: 'bug-sheet' } });
  });

  it('a cancelled dialog writes nothing', async () => {
    expect(await intake(null).svc.pickAndUpload(up({ docType: 'frs' }))).toEqual({ cancelled: true });
    await expect(fs.stat(path.join(root, 'apps/demo/docs'))).rejects.toThrow();
  });

  it('refuses a bad slug, an unknown project, bad metadata and a damaged manifest before opening the dialog', async () => {
    const { svc, asked } = intake(await file('a.md'));
    await expect(svc.pickAndUpload(up({ slug: '../x' }))).rejects.toThrow(/slug/);
    await expect(svc.pickAndUpload(up({ slug: 'nope' }))).rejects.toThrow('No project "nope".');
    await expect(svc.pickAndUpload(up({ docType: 'nope' as never }))).rejects.toThrow(/Unknown document type/);
    await expect(svc.pickAndUpload(up({ date: '2026-13-01' }))).rejects.toThrow(/YYYY-MM-DD/);
    await expect(svc.pickAndUpload(up({ module: 'x'.repeat(201) }))).rejects.toThrow(/longer than 200/);
    await fs.mkdir(path.join(root, 'apps/demo/docs/prd'), { recursive: true });
    await fs.writeFile(path.join(root, 'apps/demo/docs/prd/manifest.yaml'), 'entries: [');
    await expect(svc.pickAndUpload(up())).rejects.toThrow(/cannot be used .* nothing was changed/);
    expect(await fs.readFile(path.join(root, 'apps/demo/docs/prd/manifest.yaml'), 'utf8')).toBe('entries: [');
    expect(asked).toEqual([]);
    expect((await svc.list('demo')).prd.error).toMatch(/cannot be used/);
  });

  it('a manifest of another document type is not overwritten', async () => {
    const s = new FileStore(root);
    await s.writeData('docManifest', 'apps/demo/docs/prd/manifest.yaml', { schemaVersion: 1, docType: 'frs', entries: [] });
    await expect(intake(await file('a.md')).svc.pickAndUpload(up())).rejects.toThrow(/is for "frs", not "prd"/);
  });

  it('if the manifest cannot be written, the new file and its folder are removed', async () => {
    const { svc } = intake(await file('a.md', 'x'));
    const store = new FileStore(root, { gate });
    store.writeData = () => Promise.reject(new Error('disk full'));
    const broken = new DocumentIntake(() => store, async () => path.join(outside, 'a.md'), new ProjectQueue());
    await expect(broken.pickAndUpload(up({ module: 'm' }))).rejects.toThrow('disk full');
    expect(await fs.readdir(path.join(root, 'apps/demo/docs/prd'))).toEqual([]);
    expect(await svc.list('demo')).toMatchObject({ prd: { entries: [], error: null } });
  });

  it('two uploads at once: both recorded, neither lost (per-project queue)', async () => {
    const files = [await file('a.md', 'one'), await file('b.md', 'two')];
    let i = 0;
    const { svc } = intake(() => files[i++] ?? null);
    await Promise.all([svc.pickAndUpload(up({ module: 'A' })), svc.pickAndUpload(up({ module: 'B' }))]);
    expect((await manifest('docs/prd')).entries.map((e) => e.id).sort()).toEqual(['prd-a', 'prd-b']);
  });

  it('list returns every type; a missing manifest is empty', async () => {
    await intake(await file('a.md', 'one')).svc.pickAndUpload(up());
    const l = await intake(null).svc.list('demo');
    expect(Object.keys(l)).toEqual(['prd', 'frs', 'test-case-sheet', 'bug-sheet']);
    expect(l.prd.entries).toHaveLength(1);
    expect(l.frs).toEqual({ entries: [], error: null });
  });
});

describe('picked file safety (C-12c)', () => {
  it('refuses folders, empty files and files over the size limit (also if they grow)', async () => {
    const dir = path.join(outside, 'folder.pdf');
    await fs.mkdir(dir);
    await expect(intake(dir).svc.pickAndUpload(up())).rejects.toThrow(/not a folder/);
    await expect(intake(await file('empty.md', '')).svc.pickAndUpload(up())).rejects.toThrow(/empty/);
    await expect(intake(await file('big.md', 'x'.repeat(11)), { maxBytes: 10 }).svc.pickAndUpload(up())).rejects.toThrow(/larger than/);
    // stat says small, the read finds more: refused, not truncated
    const grown = await file('grown.md', 'x'.repeat(20));
    const svc = new DocumentIntake(() => new FileStore(root), async () => grown, new ProjectQueue(), () => undefined, {
      maxBytes: 10,
      fs: { realpath: fs.realpath, open: fs.open, stat: (async (p: string) => Object.assign(await fs.stat(p), { size: 5 })) as typeof fs.stat },
    });
    await expect(svc.pickAndUpload(up())).rejects.toThrow(/larger than/);
    await expect(fs.stat(path.join(root, 'apps/demo/docs'))).rejects.toThrow();
  });

  it('follows a picked symlink to a real file, but a symlinked target folder is refused', async () => {
    const real = await file('real.md', 'content');
    const link = path.join(outside, 'link.md');
    await fs.symlink(real, link);
    expect(await intake(link).svc.pickAndUpload(up())).toMatchObject({ entry: { files: ['docs/prd/prd/raw/link.md'] } });
    // apps/demo/docs/frs -> outside: the write must not leave the data folder
    await fs.symlink(outside, path.join(root, 'apps/demo/docs/frs'));
    await expect(intake(real).svc.pickAndUpload(up({ docType: 'frs' }))).rejects.toThrow(/outside the data folder|symlink/);
    expect((await fs.readdir(outside)).sort()).toEqual(['link.md', 'real.md']);
  });

  it('is refused in read-only mode (data from a newer app)', async () => {
    gate.report('apps/demo/app.yaml', 99);
    await expect(intake(await file('a.md')).svc.pickAndUpload(up())).rejects.toThrow();
    await expect(fs.stat(path.join(root, 'apps/demo/docs'))).rejects.toThrow();
  });
});

describe('content checks (FR-02 edge case: corrupt or password-protected)', () => {
  const bad = (ext: string, b: string | Buffer) => () => checkContent(ext, Buffer.from(b));
  it('PDF: signature required, encryption refused', () => {
    expect(bad('pdf', PDF)).not.toThrow();
    expect(bad('pdf', 'hello')).toThrow('not a valid PDF');
    expect(bad('pdf', '%PDF-1.4\ntrailer << /Encrypt 5 0 R >>')).toThrow('password-protected');
  });
  it('docx/xlsx: zip package required; an OLE file (password-protected or old format) gets its own message', () => {
    expect(bad('docx', OOXML)).not.toThrow();
    expect(bad('xlsx', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]))).toThrow('password-protected or in the old .xls format');
    expect(bad('docx', 'PK')).toThrow('not a valid .docx');
    expect(bad('docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]))).toThrow('not a valid .docx');
  });
  it('text formats: no NUL bytes', () => {
    expect(bad('md', '# fine')).not.toThrow();
    expect(bad('csv', 'a,bé')).not.toThrow();
    expect(bad('txt', 'MZ\u0000\u0000')).toThrow('does not look like a text file');
  });
  it('a corrupt upload is refused before anything is written', async () => {
    await expect(intake(await file('x.pdf', 'not a pdf')).svc.pickAndUpload(up())).rejects.toThrow(IntakeError);
    await expect(fs.stat(path.join(root, 'apps/demo/docs'))).rejects.toThrow();
  });
});

describe('entryIdBase', () => {
  it('builds safe ids from type, module and version', () => {
    expect(entryIdBase('prd', 'Checkout & Payments', '2.3')).toBe('prd-checkout-payments-v2-3');
    expect(entryIdBase('frs', 'Logín', 'beta')).toBe('frs-login-beta');
    expect(entryIdBase('bug-sheet')).toBe('bug-sheet');
    expect(entryIdBase('prd', 'x'.repeat(100), '1')).toMatch(/^prd-x+$/);
    expect(entryIdBase('prd', 'x'.repeat(100), '1').length).toBeLessThanOrEqual(64);
    expect(entryIdBase('prd', '../../', '')).toBe('prd');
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
