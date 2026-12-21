import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SchemaVersionGate } from '../schemaVersionGate';
import { INDEX_VERSION, IndexDb, type ReadFn } from './indexDb';
import { IndexService, type WorkerPort } from './indexService';
import type { WorkerMessage, WorkerReply } from './protocol';
import { classifyDataFile, listDataFiles } from './scanner';
import { createWorkerHandler } from './workerHandler';

const T = '2026-12-21T10:00:00Z';
const app = (slug: string) => ({
  schemaVersion: 1, name: `App ${slug}`, slug, platforms: ['web'],
  web: { baseUrls: { main: `https://staging.${slug}.example.com` }, allowedDomains: [`staging.${slug}.example.com`], loginType: 'password', roles: ['admin'], loginCheckUrl: `https://staging.${slug}.example.com/me`, loggedInSelector: '#avatar' },
});
const tc = (id: string, extra: object = {}) => ({
  schemaVersion: 1, id, title: `Case ${id}`, module: 'login', platforms: ['web'], steps: [{ action: 'Open', expected: 'Shown' }], priority: 'P2', status: 'approved',
  tags: ['smoke'], requirementRefs: ['FR-1'], ...extra,
});
const run = (project: string, runId: string) => ({
  schemaVersion: 1, runId, project, selection: { testCaseIds: ['TC-DEMO-LOGIN-001'] }, mode: 'fast', status: 'completed', startedAt: T,
  guard: { hostsContacted: [], blocked: [{ host: 'demo.example.com' }] },
  results: [
    { testCaseId: 'TC-DEMO-LOGIN-001', status: 'passed', durationMs: 10, retries: 0 },
    { testCaseId: 'TC-DEMO-LOGIN-002', status: 'flaky', durationMs: 20, retries: 1 },
    { testCaseId: 'TC-DEMO-LOGIN-003', status: 'failed', durationMs: 30, retries: 1 },
  ],
});

let tmp: string;
let root: string;
let dbPath: string;
const put = async (rel: string, data: unknown) => {
  const abs = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, typeof data === 'string' ? data : rel.endsWith('.json') ? JSON.stringify(data) : stringify(data));
};

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-index-')));
  root = path.join(tmp, 'data');
  dbPath = path.join(tmp, 'userData', 'index', 'index.db');
  await put('workbench.yaml', { schemaVersion: 1, qaIdentity: { name: 'Asha', code: 'AS' } });
  await put('apps/demo/app.yaml', app('demo'));
  for (const n of ['001', '002', '003']) await put(`apps/demo/test-cases/TC-DEMO-LOGIN-${n}.yaml`, tc(`TC-DEMO-LOGIN-${n}`));
  await put('runs/demo/run-1/run.json', run('demo', 'run-1'));
  await put('runs/demo/run-1/trace.zip', 'not a data file');
  await put('apps/shop/app.yaml', app('shop'));
  await put('apps/shop/test-cases/TC-SHOP-CART-001.yaml', tc('TC-SHOP-CART-001'));
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

describe('scanner', () => {
  it.each([
    ['workbench.yaml', 'workbench', null],
    ['apps/demo/app.yaml', 'app', 'demo'],
    ['apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', 'testCase', 'demo'],
    ['apps/demo/release-notes/2026-12-20_s14/delta.yaml', 'delta', 'demo'],
    ['apps/demo/sheets/bugs/columns.yaml', 'columns', 'demo'],
    ['apps/demo/proposals/script/p-7/proposal.json', 'proposal', 'demo'],
    ['apps/demo/.approvals/ap-1.json', 'approval', 'demo'],
    ['runs/demo/run-1/run.json', 'run', 'demo'],
  ])('classifies %s', (rel, kind, project) => expect(classifyDataFile(rel)).toEqual({ kind, project }));

  it.each([
    'apps/demo/source/app.yaml',
    'apps/demo/tests/web/x.yaml',
    'apps/demo/knowledge/a.yaml',
    'apps/demo/release-notes/_incoming/delta.yaml',
    'apps/Demo/app.yaml',
    'apps/demo/test-cases/../app.yaml',
    'apps/demo/test-cases/sub/TC.yaml',
    '.jobs/j1/out/app.yaml',
    'runs/demo/run-1/results/run.json',
  ])('ignores %s', (rel) => expect(classifyDataFile(rel)).toBeNull());

  it('lists only data files, never walking source/ or run evidence', async () => {
    await put('apps/demo/source/test-cases/TC-X.yaml', 'x');
    await put('apps/demo/source/deep/app.yaml', 'x');
    const all = (await listDataFiles(root)).map((f) => f.relPath);
    expect(all).toEqual([
      'workbench.yaml',
      'apps/demo/app.yaml',
      'apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml',
      'apps/demo/test-cases/TC-DEMO-LOGIN-002.yaml',
      'apps/demo/test-cases/TC-DEMO-LOGIN-003.yaml',
      'apps/shop/app.yaml',
      'apps/shop/test-cases/TC-SHOP-CART-001.yaml',
      'runs/demo/run-1/run.json',
    ]);
    expect((await listDataFiles(root, 'shop')).map((f) => f.relPath)).toEqual(['apps/shop/app.yaml', 'apps/shop/test-cases/TC-SHOP-CART-001.yaml']);
  });
});

describe('IndexDb', () => {
  const handler = () => createWorkerHandler();

  it('builds from the files, then re-reads only what changed', async () => {
    const h = handler();
    expect(await h({ op: 'open', dbPath, dataRoot: root })).toEqual({ rebuilt: true });
    const first = await h({ op: 'sync' });
    expect(first).toMatchObject({ rebuilt: true, scanned: 8, added: 8, updated: 0, removed: 0, newer: [] });
    expect(await h({ op: 'stats' })).toMatchObject({ projects: 2, testCases: 4, runs: 1, problems: 0 });
    expect(await h({ op: 'projects' })).toEqual([{ slug: 'demo', name: 'App demo', platforms: ['web'] }, { slug: 'shop', name: 'App shop', platforms: ['web'] }]);
    expect(await h({ op: 'runs', project: 'demo' })).toEqual([{ runId: 'run-1', status: 'completed', startedAt: T, total: 3, passed: 1, failed: 1, flaky: 1 }]);
    expect((await h({ op: 'testCases', project: 'demo' }))[0]).toEqual({ id: 'TC-DEMO-LOGIN-001', title: 'Case TC-DEMO-LOGIN-001', module: 'login', priority: 'P2', status: 'approved', tags: ['smoke'], requirementRefs: ['FR-1'] });

    expect(await h({ op: 'sync' })).toMatchObject({ rebuilt: false, added: 0, updated: 0, removed: 0 });

    await put('apps/demo/test-cases/TC-DEMO-LOGIN-002.yaml', tc('TC-DEMO-LOGIN-002', { title: 'Renamed case, longer' }));
    await fs.rm(path.join(root, 'apps/demo/test-cases/TC-DEMO-LOGIN-003.yaml'));
    await fs.rm(path.join(root, 'runs/demo/run-1'), { recursive: true });
    expect(await h({ op: 'sync' })).toMatchObject({ added: 0, updated: 1, removed: 2 });
    expect((await h({ op: 'testCases', project: 'demo' })).map((t) => t.title)).toEqual(['Case TC-DEMO-LOGIN-001', 'Renamed case, longer']);
    expect(await h({ op: 'stats' })).toMatchObject({ testCases: 3, runs: 0 });
  });

  it('does not read unchanged files again', async () => {
    const reads: string[] = [];
    const ok: ReadFn = async (_k, rel) => {
      reads.push(rel);
      const text = await fs.readFile(path.join(root, rel), 'utf8');
      return { state: 'ok', data: rel.endsWith('.json') ? JSON.parse(text) : (await import('yaml')).parse(text) };
    };
    const db = new IndexDb(dbPath, root);
    await db.sync(await listDataFiles(root), ok);
    reads.length = 0;
    await db.sync(await listDataFiles(root), ok);
    expect(reads).toEqual([]);
    db.close();
  });

  it('records invalid and newer files as problems and reports newer ones on every sync', async () => {
    await put('apps/demo/test-cases/TC-DEMO-LOGIN-004.yaml', { schemaVersion: 1, id: 'TC-DEMO-LOGIN-004' });
    await put('apps/demo/test-cases/TC-DEMO-LOGIN-005.yaml', tc('TC-DEMO-LOGIN-009'));
    await put('apps/demo/test-cases/TC-DEMO-LOGIN-006.yaml', 'schemaVersion: 3\nid: TC-DEMO-LOGIN-006\nfuture: true\n');
    await put('runs/demo/run-2/run.json', run('shop', 'run-2'));
    const h = handler();
    await h({ op: 'open', dbPath, dataRoot: root });
    const s = await h({ op: 'sync' });
    expect(s.newer).toEqual([{ relPath: 'apps/demo/test-cases/TC-DEMO-LOGIN-006.yaml', found: 3 }]);
    const problems = await h({ op: 'problems' });
    expect(problems.map((p) => [p.relPath, p.state])).toEqual([
      ['apps/demo/test-cases/TC-DEMO-LOGIN-004.yaml', 'invalid'],
      ['apps/demo/test-cases/TC-DEMO-LOGIN-005.yaml', 'invalid'],
      ['apps/demo/test-cases/TC-DEMO-LOGIN-006.yaml', 'newer'],
      ['runs/demo/run-2/run.json', 'invalid'],
    ]);
    expect(problems[1]!.error).toMatch(/does not match the file name/);
    expect(problems[3]!.error).toMatch(/does not match the folder/);
    expect(await h({ op: 'stats' })).toMatchObject({ testCases: 4, runs: 1, problems: 4 });
    expect((await h({ op: 'sync' })).newer).toEqual([{ relPath: 'apps/demo/test-cases/TC-DEMO-LOGIN-006.yaml', found: 3 }]);
  });

  it('a project sync leaves other projects alone', async () => {
    const h = handler();
    await h({ op: 'open', dbPath, dataRoot: root });
    await h({ op: 'sync' });
    await fs.rm(path.join(root, 'apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml'));
    expect(await h({ op: 'sync', project: 'shop' })).toMatchObject({ scanned: 2, removed: 0 });
    expect(await h({ op: 'stats' })).toMatchObject({ testCases: 4 });
    expect(await h({ op: 'sync', project: 'demo' })).toMatchObject({ removed: 1 });
  });

  it.each([
    ['corrupt file', async () => fs.writeFile(dbPath, 'this is not sqlite'.repeat(500))],
    ['older index version', async () => { const d = new Database(dbPath); d.pragma(`user_version = ${INDEX_VERSION + 1}`); d.close(); }],
    ['another data folder', async () => { const d = new Database(dbPath); d.prepare("UPDATE meta SET value = '/elsewhere' WHERE key = 'dataRoot'").run(); d.close(); }],
  ])('rebuilds after: %s', async (_label, damage) => {
    let h = handler();
    await h({ op: 'open', dbPath, dataRoot: root });
    await h({ op: 'sync' });
    await h({ op: 'close' });
    await damage();
    h = handler();
    expect(await h({ op: 'open', dbPath, dataRoot: root })).toEqual({ rebuilt: true });
    expect(await h({ op: 'sync' })).toMatchObject({ rebuilt: true, added: 8 });
    expect(await h({ op: 'stats' })).toMatchObject({ testCases: 4 });
  });

  it('keeps the index when it is healthy', async () => {
    let h = handler();
    await h({ op: 'open', dbPath, dataRoot: root });
    await h({ op: 'sync' });
    await h({ op: 'close' });
    h = handler();
    expect(await h({ op: 'open', dbPath, dataRoot: root })).toEqual({ rebuilt: false });
    expect(await h({ op: 'sync' })).toMatchObject({ added: 0, updated: 0 });
  });
});

describe('IndexService (in-process fake worker)', () => {
  type Fake = WorkerPort & { crash(): void; hang: boolean; spawned: number };
  const makeSpawn = () => {
    const state = { spawned: 0, hang: false, last: null as Fake | null };
    const spawn = (): WorkerPort => {
      const h = createWorkerHandler();
      let onMsg: (r: WorkerReply) => void = () => undefined;
      let onExit: (c: number) => void = () => undefined;
      let alive = true;
      state.spawned++;
      const port: Fake = {
        spawned: state.spawned,
        hang: false,
        postMessage: (m: WorkerMessage) => {
          if (state.hang) return;
          void h(m.req).then((result) => alive && onMsg({ id: m.id, ok: true, result }), (e: Error) => alive && onMsg({ id: m.id, ok: false, error: e.message }));
        },
        onMessage: (cb) => (onMsg = cb),
        onExit: (cb) => (onExit = cb),
        kill: () => { if (alive) { alive = false; onExit(0); } },
        crash: () => { alive = false; onExit(1); },
      };
      state.last = port;
      return port;
    };
    return { spawn, state };
  };

  it('opens, syncs and passes newer files to the gate', async () => {
    await put('apps/shop/test-cases/TC-SHOP-CART-002.yaml', 'schemaVersion: 2\n');
    const gate = new SchemaVersionGate();
    const { spawn } = makeSpawn();
    const svc = new IndexService(spawn, { dbPath, gate });
    expect(svc.status.state).toBe('not-open');
    const s = await svc.open(root);
    expect(s.added).toBe(9);
    expect(svc.status).toMatchObject({ state: 'ready', error: null });
    expect(gate.newerFiles).toEqual([{ relPath: 'apps/shop/test-cases/TC-SHOP-CART-002.yaml', found: 2 }]);
    expect(await svc.request({ op: 'stats' })).toMatchObject({ projects: 2, testCases: 4 });
  });

  it('shares one full sync between concurrent callers', async () => {
    const { spawn } = makeSpawn();
    const svc = new IndexService(spawn, { dbPath });
    const a = svc.open(root);
    const b = svc.sync();
    expect(await b).toBe(await a);
  });

  it('a crashed worker fails its requests, then is restarted and reopens the index', async () => {
    const { spawn, state } = makeSpawn();
    const svc = new IndexService(spawn, { dbPath });
    await svc.open(root);
    state.hang = true;
    const pending = svc.request({ op: 'stats' });
    state.last!.crash();
    await expect(pending).rejects.toThrow(/exit code 1/);
    state.hang = false;
    expect(await svc.request({ op: 'stats' })).toMatchObject({ testCases: 4 });
    expect(state.spawned).toBe(2);
  });

  it('a stuck worker times out and is replaced', async () => {
    const { spawn, state } = makeSpawn();
    const svc = new IndexService(spawn, { dbPath, queryTimeoutMs: 50 });
    await svc.open(root);
    state.hang = true;
    await expect(svc.request({ op: 'stats' })).rejects.toThrow(/timed out/);
    state.hang = false;
    expect(await svc.request({ op: 'stats' })).toMatchObject({ testCases: 4 });
    expect(state.spawned).toBe(2);
  });

  it('a missing data folder indexes nothing; without a data folder sync is refused', async () => {
    const { spawn } = makeSpawn();
    const svc = new IndexService(spawn, { dbPath });
    await expect(svc.open(path.join(tmp, 'missing'))).resolves.toMatchObject({ scanned: 0 });
    await expect(new IndexService(spawn, { dbPath }).sync()).rejects.toThrow(/no data folder/);
  });
});
