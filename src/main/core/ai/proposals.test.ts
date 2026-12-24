import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { contentHash, OutputError, Proposals, type OutFile } from './proposals';

let root: string;
let store: FileStore;
const JOB = '.jobs/job1';
const put = async (rel: string, text = 'x') => {
  const abs = path.join(root, JOB, 'out', rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, text);
};
const proposals = (o: ConstructorParameters<typeof Proposals>[1] = {}) => new Proposals(() => store, { now: () => new Date('2026-12-24T08:00:00Z'), newId: () => 'p-1', ...o });

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-prop-')));
  store = new FileStore(root);
  await fs.mkdir(path.join(root, JOB, 'out'), { recursive: true });
  await fs.mkdir(path.join(root, 'apps', 'demo'), { recursive: true });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('contentHash', () => {
  it('is the sha256 of sorted [path, sha256] pairs: order-independent, content- and name-sensitive', () => {
    const a: OutFile = { path: 'a.json', bytes: Buffer.from('1') };
    const b: OutFile = { path: 'b/c.md', bytes: Buffer.from('2') };
    const h = contentHash([a, b]);
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    expect(h).toBe(sha(JSON.stringify([['a.json', sha('1')], ['b/c.md', sha('2')]])));
    expect(contentHash([b, a])).toBe(h);
    expect(contentHash([a, { ...b, bytes: Buffer.from('3') }])).not.toBe(h);
    expect(contentHash([a, { ...b, path: 'b/d.md' }])).not.toBe(h);
  });
});

describe('Proposals.collectOut', () => {
  it('reads every file under out/, nested, sorted, as bytes', async () => {
    await put('cases.json', '{"a":1}');
    await put('scripts/web/login.spec.ts', 'test()');
    await put('B.md', 'b');
    const files = await proposals().collectOut(JOB);
    expect(files.map((f) => [f.path, f.bytes.toString()])).toEqual([
      ['B.md', 'b'],
      ['cases.json', '{"a":1}'],
      ['scripts/web/login.spec.ts', 'test()'],
    ]);
  });

  it('an empty out/ gives no files', async () => {
    expect(await proposals().collectOut(JOB)).toEqual([]);
  });

  it.each(['.hidden', 'a b ', 'x.', 'CON.txt', 'nul', '-dash', 'a:b'])('refuses the name %j', async (name) => {
    await put(name);
    await expect(proposals().collectOut(JOB)).rejects.toThrow(OutputError);
  });

  it('refuses proposal.json at the top (any case), allows it deeper', async () => {
    await put('Proposal.JSON');
    await expect(proposals().collectOut(JOB)).rejects.toThrow(/reserved for the app/);
    await fs.rm(path.join(root, JOB, 'out', 'Proposal.JSON'));
    await put('sub/proposal.json');
    expect((await proposals().collectOut(JOB)).map((f) => f.path)).toEqual(['sub/proposal.json']);
  });

  it('refuses links to files and folders, and a linked out/ itself', async () => {
    await fs.writeFile(path.join(root, 'secret.txt'), 's');
    await fs.symlink(path.join(root, 'secret.txt'), path.join(root, JOB, 'out', 'leak.txt'));
    await expect(proposals().collectOut(JOB)).rejects.toThrow(/not a plain file or folder/);
    await fs.rm(path.join(root, JOB, 'out', 'leak.txt'));
    await fs.symlink(path.join(root, 'apps'), path.join(root, JOB, 'out', 'apps'));
    await expect(proposals().collectOut(JOB)).rejects.toThrow(/not a plain file or folder/);
    await fs.rm(path.join(root, JOB, 'out'), { recursive: true });
    await fs.symlink(path.join(root, 'apps'), path.join(root, JOB, 'out'));
    await expect(proposals().collectOut(JOB)).rejects.toThrow(/out\/ is missing or is not a plain folder/);
  });

  it('a missing out/ is refused', async () => {
    await fs.rm(path.join(root, JOB, 'out'), { recursive: true });
    await expect(proposals().collectOut(JOB)).rejects.toThrow(/missing/);
  });

  it('depth, count and size limits', async () => {
    await put('a/b/c/d.txt');
    expect(await proposals().collectOut(JOB)).toHaveLength(1);
    await put('a/b/c/e/f.txt');
    await expect(proposals().collectOut(JOB)).rejects.toThrow(/nested more than 4 levels/);
    await fs.rm(path.join(root, JOB, 'out', 'a'), { recursive: true });
    for (const n of ['1', '2', '3']) await put(`${n}.txt`, 'abcd');
    expect(await proposals().collectOut(JOB, { maxFiles: 3 })).toHaveLength(3);
    await expect(proposals().collectOut(JOB, { maxFiles: 2 })).rejects.toThrow(/more than 2 files/);
    expect(await proposals().collectOut(JOB, { maxBytes: 12 })).toHaveLength(3);
    await expect(proposals().collectOut(JOB, { maxBytes: 11 })).rejects.toThrow(/larger than 11 bytes/);
  });
});

describe('Proposals.publish', () => {
  const files: OutFile[] = [
    { path: 'cases.json', bytes: Buffer.from('[1]') },
    { path: 'notes/readme.md', bytes: Buffer.from('# hi') },
  ];

  it('writes proposals/<type>/<id>/ with the files and a valid proposal.json (pending-approval)', async () => {
    const p = await proposals().publish({ slug: 'demo', type: 'test-cases', jobId: 'job1', inputs: ['DOC-1'], files });
    expect(p).toEqual({ id: 'p-1', rel: 'apps/demo/proposals/test-cases/p-1', contentHash: contentHash(files) });
    const dir = path.join(root, p.rel);
    expect(await fs.readFile(path.join(dir, 'cases.json'), 'utf8')).toBe('[1]');
    expect(await fs.readFile(path.join(dir, 'notes', 'readme.md'), 'utf8')).toBe('# hi');
    expect(await store.readData('proposal', `${p.rel}/proposal.json`)).toEqual({
      schemaVersion: 1,
      id: 'p-1',
      type: 'test-cases',
      jobId: 'job1',
      createdAt: '2026-12-24T08:00:00.000Z',
      inputs: ['DOC-1'],
      files: ['cases.json', 'notes/readme.md'],
      contentHash: contentHash(files),
      status: 'pending-approval',
    });
    expect(await fs.readdir(path.join(root, 'apps/demo/proposals/test-cases'))).toEqual(['p-1']);
  });

  it('nothing is left behind when it fails, and an existing proposal is never overwritten', async () => {
    await proposals().publish({ slug: 'demo', type: 'script', jobId: 'job1', inputs: [], files });
    await expect(proposals().publish({ slug: 'demo', type: 'script', jobId: 'job2', inputs: [], files })).rejects.toThrow(/already exists/);
    expect(await fs.readdir(path.join(root, 'apps/demo/proposals/script'))).toEqual(['p-1']);
    await expect(proposals({ newId: () => 'bad id' }).publish({ slug: 'demo', type: 'script', jobId: 'job1', inputs: [], files })).rejects.toThrow();
    expect(await fs.readdir(path.join(root, 'apps/demo/proposals/script'))).toEqual(['p-1']);
  });

  it('needs at least one file; random ids by default', async () => {
    await expect(proposals().publish({ slug: 'demo', type: 'script', jobId: 'job1', inputs: [], files: [] })).rejects.toThrow(/at least one file/);
    const p = await new Proposals(() => store).publish({ slug: 'demo', type: 'script', jobId: 'job1', inputs: [], files });
    expect(p.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('Proposals.sweepTemp', () => {
  it('removes only .tmp- folders under apps/*/proposals/*/', async () => {
    for (const d of ['apps/demo/proposals/script/.tmp-a', 'apps/demo/proposals/script/p-1', 'apps/demo/proposals/test-cases/.tmp-b', 'apps/shop/proposals/script/.tmp-c', 'apps/demo/.tmp-x', 'apps/BAD SLUG/proposals/script/.tmp-d']) {
      await fs.mkdir(path.join(root, d), { recursive: true });
    }
    await fs.writeFile(path.join(root, 'apps/demo/proposals/script/.tmp-a/f'), 'x');
    expect((await proposals().sweepTemp()).sort()).toEqual(['apps/demo/proposals/script/.tmp-a', 'apps/demo/proposals/test-cases/.tmp-b', 'apps/shop/proposals/script/.tmp-c']);
    expect(await fs.readdir(path.join(root, 'apps/demo/proposals/script'))).toEqual(['p-1']);
    expect(await fs.readdir(path.join(root, 'apps/demo'))).toContain('.tmp-x');
    expect(await fs.readdir(path.join(root, 'apps/BAD SLUG/proposals/script'))).toEqual(['.tmp-d']);
  });

  it('nothing to do without apps/', async () => {
    await fs.rm(path.join(root, 'apps'), { recursive: true });
    expect(await proposals().sweepTemp()).toEqual([]);
  });
});
