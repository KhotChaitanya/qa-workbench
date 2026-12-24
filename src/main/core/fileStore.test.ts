import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DataFileError, FileStore, PathError, type Fs } from './fileStore';

let root: string;
let outside: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-fs-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-out-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

const workbench = { schemaVersion: 1 as const, qaIdentity: { name: 'Asha', code: 'AS' } };
const listTmp = async (dir: string) => (await fs.readdir(dir)).filter((f) => f.endsWith('.tmp'));
const errno = (c: string) => Object.assign(new Error(c), { code: c });

describe('round trip', () => {
  it('writes YAML atomically, validates and fills defaults on read', async () => {
    const store = new FileStore(root);
    await store.writeData('workbench', 'workbench.yaml', workbench);
    const text = await fs.readFile(path.join(root, 'workbench.yaml'), 'utf8');
    expect(text).toContain('qaIdentity:');
    const back = await store.readData('workbench', 'workbench.yaml');
    expect(back.qaIdentity.code).toBe('AS');
    expect(back.preferences?.retentionRuns).toBe(50);
    expect(await listTmp(root)).toEqual([]);
  });
  it('writes JSON for .json paths and creates parent folders', async () => {
    const store = new FileStore(root);
    const rel = store.projectPath('demo', 'proposals', 'script', 'p-1', 'proposal.json');
    await store.writeData('proposal', rel, {
      schemaVersion: 1, id: 'p-1', type: 'script', jobId: 'job-1', createdAt: '2026-12-21T10:00:00Z', files: ['a.spec.ts'], contentHash: 'a'.repeat(64), status: 'pending-approval',
    });
    expect(JSON.parse(await fs.readFile(path.join(root, rel), 'utf8')).id).toBe('p-1');
  });
  it('does not mutate the caller object', async () => {
    const store = new FileStore(root);
    const input = structuredClone(workbench);
    await store.writeData('workbench', 'workbench.yaml', input);
    expect(input).toEqual(workbench);
  });
});

describe('validation', () => {
  it('refuses to write invalid data and leaves the old file untouched', async () => {
    const store = new FileStore(root);
    await store.writeData('workbench', 'workbench.yaml', workbench);
    const before = await fs.readFile(path.join(root, 'workbench.yaml'), 'utf8');
    await expect(store.writeData('workbench', 'workbench.yaml', { ...workbench, qaIdentity: { name: 'x' } } as never)).rejects.toThrow(DataFileError);
    expect(await fs.readFile(path.join(root, 'workbench.yaml'), 'utf8')).toBe(before);
    expect(await listTmp(root)).toEqual([]);
  });
  it('reports schema errors, broken YAML and duplicate keys on read', async () => {
    const store = new FileStore(root);
    await fs.writeFile(path.join(root, 'a.yaml'), 'schemaVersion: 1\nqaIdentity: {name: A}\n');
    await fs.writeFile(path.join(root, 'b.yaml'), 'schemaVersion: [1\n');
    await fs.writeFile(path.join(root, 'c.yaml'), 'schemaVersion: 1\nschemaVersion: 1\nqaIdentity: {name: A, code: AB}\n');
    const err = await store.readData('workbench', 'a.yaml').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DataFileError);
    expect((err as DataFileError).errors).toContainEqual({ path: '/qaIdentity', message: 'missing field "code"' });
    await expect(store.readData('workbench', 'b.yaml')).rejects.toThrow(/not valid YAML/);
    await expect(store.readData('workbench', 'c.yaml')).rejects.toThrow(/not valid YAML/);
  });
  it('refuses files above the size limit', async () => {
    const store = new FileStore(root, { maxReadBytes: 10 });
    await fs.writeFile(path.join(root, 'big.yaml'), 'x'.repeat(11));
    await expect(store.readText('big.yaml')).rejects.toThrow(/larger than 10 bytes/);
  });
});

describe('path containment', () => {
  it.each(['../x.yaml', '/etc/passwd', '\\\\server\\share\\x', 'C:\\x.yaml', 'apps/../../x.yaml', 'a/\u0000b', ''])('refuses %j', async (p) => {
    const store = new FileStore(root);
    await expect(store.writeAtomic(p, 'x')).rejects.toThrow(PathError);
    await expect(store.readText(p)).rejects.toThrow(PathError);
  });
  it('treats percent signs literally (no URL decoding)', async () => {
    const store = new FileStore(root);
    await store.writeAtomic('docs/report 100%.txt', 'a');
    await store.writeAtomic('%2e%2e/x.txt', 'b');
    expect(await fs.readFile(path.join(root, 'docs', 'report 100%.txt'), 'utf8')).toBe('a');
    expect(await fs.readFile(path.join(root, '%2e%2e', 'x.txt'), 'utf8')).toBe('b');
  });
  it('validates project slugs', () => {
    const store = new FileStore(root);
    expect(store.projectPath('demo', 'app.yaml')).toBe('apps/demo/app.yaml');
    for (const s of ['../demo', 'Demo', 'a/b', '']) expect(() => store.projectPath(s, 'app.yaml')).toThrow(PathError);
  });
  it('refuses a symlinked folder that points outside the data folder', async () => {
    await fs.mkdir(path.join(root, 'apps'));
    await fs.symlink(outside, path.join(root, 'apps', 'demo'), 'dir');
    await fs.writeFile(path.join(outside, 'secret.yaml'), 'secret: 1\n');
    const store = new FileStore(root);
    await expect(store.writeAtomic('apps/demo/app.yaml', 'x')).rejects.toThrow(/symlink/);
    await expect(store.readText('apps/demo/secret.yaml')).rejects.toThrow(/symlink/);
    expect(await fs.readdir(outside)).toEqual(['secret.yaml']);
  });
  it('creates a missing root on the first write', async () => {
    const store = new FileStore(path.join(root, 'not-yet', 'there'));
    await store.writeAtomic('a/b.txt', 'x');
    expect(await fs.readFile(path.join(root, 'not-yet', 'there', 'a', 'b.txt'), 'utf8')).toBe('x');
  });
  it('creates no folders outside the data folder through a symlinked folder (deep missing path)', async () => {
    await fs.mkdir(path.join(root, 'apps'));
    await fs.symlink(outside, path.join(root, 'apps', 'demo'), 'dir');
    const store = new FileStore(root);
    await expect(store.writeAtomic('apps/demo/docs/prd/login/raw/a.md', 'x')).rejects.toThrow(/symlink/);
    expect(await fs.readdir(outside)).toEqual([]);
  });
  it('refuses a symlinked file', async () => {
    await fs.writeFile(path.join(outside, 'target.yaml'), 'a: 1\n');
    await fs.symlink(path.join(outside, 'target.yaml'), path.join(root, 'link.yaml'));
    const store = new FileStore(root);
    await expect(store.readText('link.yaml')).rejects.toThrow(/is a symlink/);
    await expect(store.writeAtomic('link.yaml', 'b: 2\n')).rejects.toThrow(/is a symlink/);
    expect(await fs.readFile(path.join(outside, 'target.yaml'), 'utf8')).toBe('a: 1\n');
  });
  it('works when the data root itself is reached through a symlink', async () => {
    const link = path.join(outside, 'root-link');
    await fs.symlink(root, link, 'dir');
    const store = new FileStore(link);
    await store.writeAtomic('ok.yaml', 'a: 1\n');
    expect(await store.readText('ok.yaml')).toBe('a: 1\n');
  });
});

describe('removeDir', () => {
  it('deletes a folder tree; a missing folder is fine; the data folder itself and links are refused', async () => {
    const store = new FileStore(root);
    await store.writeAtomic('a/b/c.txt', 'x');
    await store.removeDir('a');
    await expect(fs.access(path.join(root, 'a'))).rejects.toThrow();
    await store.removeDir('a');
    await store.removeDir('never/there');
    await expect(store.removeDir('.')).rejects.toThrow(PathError);
    await fs.symlink(outside, path.join(root, 'out-link'), 'dir');
    await fs.writeFile(path.join(outside, 'keep.txt'), 'k');
    await expect(store.removeDir('out-link')).rejects.toThrow(/symlink/);
    expect(await fs.readdir(outside)).toEqual(['keep.txt']);
  });
});

describe('removeFile', () => {
  it('deletes a file; a missing file is fine', async () => {
    const store = new FileStore(root);
    await store.writeAtomic('jira.json', '{}');
    await store.removeFile('jira.json');
    await expect(fs.access(path.join(root, 'jira.json'))).rejects.toThrow();
    await store.removeFile('jira.json');
    await store.removeFile('never/there.json');
  });
  it('refuses links, folders, paths outside and files under a linked folder; nothing outside is touched', async () => {
    await fs.writeFile(path.join(outside, 'target.json'), '{}');
    await fs.symlink(path.join(outside, 'target.json'), path.join(root, 'link.json'));
    await fs.symlink(outside, path.join(root, 'dirlink'), 'dir');
    await fs.mkdir(path.join(root, 'folder'));
    const store = new FileStore(root);
    await expect(store.removeFile('link.json')).rejects.toThrow(/is a symlink/);
    await expect(store.removeFile('folder')).rejects.toThrow(/is a folder/);
    await expect(store.removeFile('dirlink/target.json')).rejects.toThrow(/symlink/);
    await expect(store.removeFile('../x.json')).rejects.toThrow(PathError);
    expect(await fs.readdir(outside)).toEqual(['target.json']);
    expect((await fs.lstat(path.join(root, 'link.json'))).isSymbolicLink()).toBe(true);
    expect((await fs.stat(path.join(root, 'folder'))).isDirectory()).toBe(true);
  });
});

describe('rename retries (Windows antivirus / indexer locks, simulated)', () => {
  function flakyFs(failures: string[]): { fs: Fs; renames: () => number } {
    let n = 0;
    const wrapped: Fs = {
      ...fs,
      rename: async (a, b) => {
        n++;
        const f = failures.shift();
        if (f) throw errno(f);
        return fs.rename(a, b);
      },
    };
    return { fs: wrapped, renames: () => n };
  }

  it('retries EPERM/EBUSY with backoff and then succeeds', async () => {
    const sleeps: number[] = [];
    const f = flakyFs(['EPERM', 'EBUSY']);
    const store = new FileStore(root, { fs: f.fs, sleep: async (ms) => void sleeps.push(ms) });
    await store.writeAtomic('a.yaml', 'a: 1\n');
    expect(f.renames()).toBe(3);
    expect(sleeps).toEqual([50, 100]);
    expect(await fs.readFile(path.join(root, 'a.yaml'), 'utf8')).toBe('a: 1\n');
    expect(await listTmp(root)).toEqual([]);
  });
  it('gives up after 5 attempts, keeps the old content and removes the temp file', async () => {
    await fs.writeFile(path.join(root, 'a.yaml'), 'old\n');
    const sleeps: number[] = [];
    const f = flakyFs(['EBUSY', 'EBUSY', 'EBUSY', 'EBUSY', 'EBUSY', 'EBUSY']);
    const store = new FileStore(root, { fs: f.fs, sleep: async (ms) => void sleeps.push(ms) });
    await expect(store.writeAtomic('a.yaml', 'new\n')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(f.renames()).toBe(5);
    expect(sleeps).toEqual([50, 100, 200, 400]);
    expect(await fs.readFile(path.join(root, 'a.yaml'), 'utf8')).toBe('old\n');
    expect(await listTmp(root)).toEqual([]);
  });
  it('does not retry other errors', async () => {
    const f = flakyFs(['ENOSPC']);
    const store = new FileStore(root, { fs: f.fs, sleep: async () => undefined });
    await expect(store.writeAtomic('a.yaml', 'x')).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(f.renames()).toBe(1);
    expect(await listTmp(root)).toEqual([]);
  });
});

describe('concurrency', () => {
  it('parallel writers never produce a mixed or partial file', async () => {
    const store = new FileStore(root);
    const docs = Array.from({ length: 20 }, (_, i) => ({ schemaVersion: 1 as const, qaIdentity: { name: `n${i}`.repeat(60), code: 'AB' } }));
    await Promise.all(docs.map((d) => store.writeData('workbench', 'workbench.yaml', d)));
    const back = await store.readData('workbench', 'workbench.yaml');
    expect(docs.map((d) => d.qaIdentity.name)).toContain(back.qaIdentity.name);
    expect(await listTmp(root)).toEqual([]);
  });
});
