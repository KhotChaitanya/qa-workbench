import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ReadOnlyError, SchemaVersionGate } from '../schemaVersionGate';
import { assertUnchanged, ConflictError, currentHash, EditorSaves, hashText, projectRelPath, ProjectQueue } from './projectQueue';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TC = (id: string, title = 'Login works') =>
  `# QA note: keep this comment\nschemaVersion: 1\nid: ${id}\ntitle: ${title}\nmodule: login\nplatforms: [web]\nsteps:\n  - action: Open login\n    expected: Form shown\npriority: P1\nstatus: draft\n`;

describe('ProjectQueue', () => {
  it('runs tasks of one project one at a time, in order; other projects in parallel', async () => {
    const q = new ProjectQueue();
    const log: string[] = [];
    const task = (name: string, ms: number) => async () => {
      log.push(`start ${name}`);
      await sleep(ms);
      log.push(`end ${name}`);
      return name;
    };
    const all = Promise.all([q.run('demo', task('a1', 40)), q.run('demo', task('a2', 5)), q.run('shop', task('b1', 10))]);
    expect(q.pending('demo')).toBe(2);
    expect(await all).toEqual(['a1', 'a2', 'b1']);
    expect(log.indexOf('end a1')).toBeLessThan(log.indexOf('start a2')); // no interleaving in demo
    expect(log.indexOf('start b1')).toBeLessThan(log.indexOf('end a1')); // shop did not wait for demo
    expect(q.pending('demo')).toBe(0);
  });

  it('a failing task does not block the next one', async () => {
    const q = new ProjectQueue();
    const bad = q.run('demo', async () => {
      throw new Error('approval failed');
    });
    const good = q.run('demo', async () => 'next ran');
    await expect(bad).rejects.toThrow('approval failed');
    expect(await good).toBe('next ran');
  });

  it('refuses invalid project slugs', async () => {
    await expect(new ProjectQueue().run('../x', async () => 1)).rejects.toThrow(/slug/);
  });
});

describe('projectRelPath', () => {
  it.each([
    ['test-cases/TC-DEMO-LOGIN-001.yaml', 'apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml'],
    ['tests/web/login.spec.ts', 'apps/demo/tests/web/login.spec.ts'],
    ['tests\\web\\login.spec.ts', 'apps/demo/tests/web/login.spec.ts'],
    ['knowledge/screens/login.md', 'apps/demo/knowledge/screens/login.md'],
  ])('allows %s', (rel, out) => expect(projectRelPath('demo', rel)).toBe(out));

  it.each([
    '../shop/test-cases/TC-SHOP-CART-001.yaml', // stays inside the data folder but leaves the project
    'tests/../../shop/tests/x.ts',
    'source/src/app.ts', // read-only application source
    '.approvals/ap-1.json',
    'proposals/script/p-1/proposal.json',
    'app.yaml',
    'accounts.yaml',
    '/etc/passwd',
    'C:/Windows/x',
    'tests//x.ts',
    'tests/./x.ts',
    '',
  ])('refuses %s', (rel) => expect(() => projectRelPath('demo', rel)).toThrow());
});

describe('EditorSaves and the in-queue conflict check', () => {
  let root: string;
  let saved: string[];
  let gate: SchemaVersionGate;
  let store: FileStore;
  let saves: EditorSaves;
  let q: ProjectQueue;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-q-')));
    gate = new SchemaVersionGate();
    store = new FileStore(root, { gate });
    q = new ProjectQueue();
    saved = [];
    saves = new EditorSaves(q, () => store, (p, rel) => saved.push(`${p}:${rel}`));
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  const rel = 'test-cases/TC-DEMO-LOGIN-001.yaml';
  const abs = () => path.join(root, 'apps/demo', rel);

  it('creates a new file (expected null), then saves an edit made on the current version', async () => {
    const r1 = await saves.save('demo', rel, null, TC('TC-DEMO-LOGIN-001'));
    expect(r1).toEqual({ ok: true, hash: hashText(TC('TC-DEMO-LOGIN-001')) });
    const r2 = await saves.save('demo', rel, r1.ok ? r1.hash : '', TC('TC-DEMO-LOGIN-001', 'Login works with SSO'));
    expect(r2.ok).toBe(true);
    const text = await fs.readFile(abs(), 'utf8');
    expect(text).toContain('# QA note: keep this comment'); // saved as typed, comments kept
    expect(text).toContain('Login works with SSO');
    expect(saved).toEqual(['demo:apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', 'demo:apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml']);
  });

  it('an approval queued before the save changes the file: the save is a conflict, nothing is overwritten', async () => {
    const first = await saves.save('demo', rel, null, TC('TC-DEMO-LOGIN-001'));
    const opened = first.ok ? first.hash : '';
    // An approval for the same project is already in the queue and rewrites the file...
    const approval = q.run('demo', async () => {
      await sleep(30);
      await assertUnchanged(store, `apps/demo/${rel}`, opened);
      await store.writeAtomic(`apps/demo/${rel}`, TC('TC-DEMO-LOGIN-001', 'Approved by AI proposal'));
    });
    // ...while the QA saves an edit based on the version they opened.
    const edit = saves.save('demo', rel, opened, TC('TC-DEMO-LOGIN-001', 'QA edit'));
    await approval;
    const r = await edit;
    expect(r).toEqual({ ok: false, conflict: true, currentHash: hashText(TC('TC-DEMO-LOGIN-001', 'Approved by AI proposal')) });
    expect(await fs.readFile(abs(), 'utf8')).toContain('Approved by AI proposal');
  });

  it('creating a file that appeared meanwhile is a conflict too', async () => {
    await saves.save('demo', rel, null, TC('TC-DEMO-LOGIN-001'));
    expect(await saves.save('demo', rel, null, TC('TC-DEMO-LOGIN-001', 'Other'))).toMatchObject({ ok: false, conflict: true });
  });

  it('refuses invalid test cases with readable errors and writes nothing', async () => {
    const r1 = await saves.save('demo', rel, null, 'schemaVersion: 1\nid: TC-DEMO-LOGIN-001\n');
    expect(r1.ok === false && !r1.conflict && r1.errors.join(' ')).toMatch(/missing field "title"/);
    const r2 = await saves.save('demo', rel, null, 'a: [unclosed');
    expect(r2.ok === false && !r2.conflict && r2.errors[0]).toMatch(/not valid YAML/);
    const r3 = await saves.save('demo', rel, null, TC('TC-DEMO-LOGIN-002'));
    expect(r3).toEqual({ ok: false, conflict: false, errors: ['/id must match the file name'] });
    expect(await currentHash(store, `apps/demo/${rel}`)).toBeNull();
    expect(saved).toEqual([]);
  });

  it('non-data files (scripts) are saved without schema checks', async () => {
    expect((await saves.save('demo', 'tests/web/login.spec.ts', null, "test('x', async () => {});\n")).ok).toBe(true);
  });

  it('refuses paths outside the editable project folders', async () => {
    await expect(saves.save('demo', '../shop/tests/x.ts', null, 'x')).rejects.toThrow(/refused path/);
    await expect(saves.save('demo', 'source/app.ts', null, 'x')).rejects.toThrow(/cannot be edited/);
  });

  it('read-only data folder (C-04): the save fails and nothing is written', async () => {
    gate.report('workbench.yaml', 2);
    await expect(saves.save('demo', rel, null, TC('TC-DEMO-LOGIN-001'))).rejects.toThrow(ReadOnlyError);
    expect(await currentHash(store, `apps/demo/${rel}`)).toBeNull();
  });

  it('ConflictError carries both hashes', async () => {
    await saves.save('demo', rel, null, TC('TC-DEMO-LOGIN-001'));
    const e = await assertUnchanged(store, `apps/demo/${rel}`, 'f'.repeat(64)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect((e as ConflictError).actual).toBe(hashText(TC('TC-DEMO-LOGIN-001')));
  });
});
