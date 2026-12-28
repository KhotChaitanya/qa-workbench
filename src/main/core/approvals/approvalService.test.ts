import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ApprovalRefused, ApprovalService, type ApprovalFileInput, type ApprovalRequest } from './approvalService';
import { ConflictError, hashText, ProjectQueue } from './projectQueue';
import { approvalFixture, FILES, PROPOSAL_NEW, PROPOSAL_OLD, SPEC, TC_NEW, TC_OLD } from './__fixtures__/approvalFixture';

const repo = path.resolve(__dirname, '../../../..');
const child = path.join(__dirname, '__fixtures__', 'crashChild.ts');
let root: string;
let applied: string[];
let svc: ApprovalService;
const P = (rel: string) => path.join(root, 'apps/demo', rel);
const read = (rel: string) => fs.readFile(P(rel), 'utf8').catch(() => null);
const exists = (rel: string) => fs.access(P(rel)).then(() => true, () => false);
const journal = async () => JSON.parse((await read('.approvals/ap-1.json'))!) as { state: string };

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-ap-')));
  await fs.mkdir(path.dirname(P(FILES.testCase)), { recursive: true });
  await fs.mkdir(path.dirname(P(FILES.proposal)), { recursive: true });
  await fs.writeFile(P(FILES.testCase), TC_OLD);
  await fs.writeFile(P(FILES.proposal), PROPOSAL_OLD);
  applied = [];
  svc = new ApprovalService(new ProjectQueue(), () => new FileStore(root), (p) => applied.push(p));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

const request = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ ...approvalFixture(hashText).request, ...over });
const allNew = async () => {
  expect(await read(FILES.spec)).toBe(SPEC);
  expect(await read(FILES.testCase)).toBe(TC_NEW);
  expect(await read(FILES.proposal)).toBe(PROPOSAL_NEW);
};
const allOld = async () => {
  expect(await read(FILES.spec)).toBeNull();
  expect(await read(FILES.testCase)).toBe(TC_OLD);
  expect(await read(FILES.proposal)).toBe(PROPOSAL_OLD);
};

describe('apply', () => {
  it('places every file, records the journal as applied and removes the staged copies', async () => {
    expect(await svc.apply('demo', request())).toEqual({ ok: true });
    await allNew();
    const j = await journal();
    expect(j).toMatchObject({ state: 'applied', decision: 'approved', by: 'AR01', files: [{ staged: 'staged/0', to: FILES.spec, sha256: hashText(SPEC) }, { staged: 'staged/1' }, { staged: 'staged/2' }] });
    expect(await exists('.approvals/ap-1')).toBe(false);
    expect(applied).toEqual(['demo']);
  });

  it('a files builder runs inside the queue, after the tasks queued before it', async () => {
    const queue = new ProjectQueue();
    const s = new ApprovalService(queue, () => new FileStore(root));
    const files = request().files as ApprovalFileInput[];
    let release!: () => void;
    void queue.run('demo', () => new Promise<void>((r) => (release = r)));
    let built = false;
    const r = s.apply('demo', request({ files: async () => ((built = true), files) }));
    await new Promise((x) => setTimeout(x, 20));
    expect(built).toBe(false);
    release();
    expect(await r).toEqual({ ok: true });
    expect(built).toBe(true);
    await allNew();
  });

  it('a files builder refuses with ApprovalRefused (error) or ConflictError (conflict); nothing is written', async () => {
    expect(await svc.apply('demo', request({ files: () => Promise.reject(new ApprovalRefused('not now')) }))).toEqual({ ok: false, errors: ['not now'] });
    expect(await svc.apply('demo', request({ files: () => Promise.reject(new ConflictError('x/y', 'a', 'b')) }))).toEqual({ ok: false, conflict: { to: 'x/y', expected: 'a', actual: 'b' } });
    await expect(svc.apply('demo', request({ files: () => Promise.reject(new Error('disk')) }))).rejects.toThrow('disk');
    await allOld();
    expect(await exists('.approvals')).toBe(false);
  });

  it('a file changed since review is a conflict: nothing is staged, written or journaled', async () => {
    await fs.writeFile(P(FILES.testCase), TC_OLD.replace('Login works', 'Login works (edited)'));
    const r = await svc.apply('demo', request());
    expect(r).toMatchObject({ ok: false, conflict: { to: FILES.testCase, expected: hashText(TC_OLD) } });
    expect(await read(FILES.spec)).toBeNull();
    expect(await exists('.approvals')).toBe(false);
  });

  it("the caller's own check (proposal hash) can refuse inside the queue", async () => {
    const { ConflictError } = await import('./projectQueue');
    const r = await svc.apply('demo', request({ verify: async () => { throw new ConflictError(FILES.proposal, 'x', 'y'); } }));
    expect(r).toMatchObject({ ok: false, conflict: { to: FILES.proposal } });
    await allOld();
  });

  it('refuses targets outside the approval folders, invalid data files, duplicates and a reused approval id', async () => {
    const bad = await svc.apply('demo', request({ files: [{ to: 'source/app.ts', text: 'x', expectedHash: null }, { to: 'app.yaml', text: 'x', expectedHash: null }, { to: '../shop/tests/x.ts', text: 'x', expectedHash: null }] }));
    expect(bad.ok === false && 'errors' in bad && bad.errors).toHaveLength(3);
    const invalid = await svc.apply('demo', request({ files: [{ to: FILES.testCase, text: 'schemaVersion: 1\nid: TC-DEMO-LOGIN-001\n', expectedHash: hashText(TC_OLD) }] }));
    expect(invalid.ok === false && 'errors' in invalid && invalid.errors.join()).toMatch(/missing field/);
    const first = (request().files as ApprovalFileInput[])[0]!;
    const dup = await svc.apply('demo', request({ files: [first, first] }));
    expect(dup.ok === false && 'errors' in dup && dup.errors).toEqual(['the same file is listed twice']);
    await allOld();
    expect(await svc.apply('demo', request())).toEqual({ ok: true });
    expect(await svc.apply('demo', request())).toEqual({ ok: false, errors: ['approval ap-1 was already recorded'] });
  });

  it('a rejection is journaled the same way (only the proposal status changes)', async () => {
    const rejected = PROPOSAL_OLD.replace('pending-approval', 'rejected');
    expect(await svc.apply('demo', request({ decision: 'rejected', note: 'wrong locator', files: [{ to: FILES.proposal, text: rejected, expectedHash: hashText(PROPOSAL_OLD) }] }))).toEqual({ ok: true });
    expect(await read(FILES.proposal)).toBe(rejected);
    expect(await journal()).toMatchObject({ decision: 'rejected', note: 'wrong locator', state: 'applied' });
  });
});

/** Run the approval in a child process and kill -9 it at `step`. */
async function crashAt(step: string): Promise<void> {
  const p = spawn(process.execPath, ['-e', "require('jiti').createJiti(process.cwd() + '/').import(process.argv[1])", child, root, 'demo', step], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`child never reached ${step}: ${out} ${err}`)), 20_000);
    p.stdout.on('data', (d) => {
      out += d;
      if (out.includes(`AT ${step}`)) {
        clearTimeout(t);
        resolve();
      }
    });
    p.on('exit', () => reject(new Error(`child exited early: ${out} ${err}`)));
  });
  p.kill('SIGKILL');
  await new Promise((r) => p.once('exit', r));
}

describe('kill -9 during an approval, then replay at the next start', () => {
  it('after staging, before the journal: nothing was decided; staged copies removed, targets untouched', async () => {
    await crashAt('staged');
    expect(await exists('.approvals/ap-1/staged/2')).toBe(true);
    expect(await exists('.approvals/ap-1.json')).toBe(false);
    await allOld();
    expect(await svc.replay('demo')).toEqual({ completed: [], cleaned: ['ap-1'], broken: [] });
    await allOld();
    expect(await exists('.approvals/ap-1')).toBe(false);
  });

  it.each(['moved:0', 'moved:1'])('between file moves (%s): replay places the rest', async (step) => {
    await crashAt(step);
    expect((await journal()).state).toBe('pending');
    expect(await read(FILES.spec)).toBe(SPEC); // first file already moved
    expect(await read(FILES.proposal)).toBe(PROPOSAL_OLD); // last file not yet
    expect(await svc.replay('demo')).toEqual({ completed: ['ap-1'], cleaned: [], broken: [] });
    await allNew();
    expect((await journal()).state).toBe('applied');
    expect(await exists('.approvals/ap-1')).toBe(false);
    expect(applied).toEqual(['demo']);
  });

  it('after the journal says applied, before cleanup: replay only removes the staged copies', async () => {
    await crashAt('applied');
    await allNew();
    expect(await svc.replay('demo')).toEqual({ completed: [], cleaned: ['ap-1'], broken: [] });
    await allNew();
  });

  it('replayAll covers every project; a second replay finds nothing to do', async () => {
    await crashAt('moved:0');
    expect(Object.keys(await svc.replayAll())).toEqual(['demo']);
    await allNew();
    expect(await svc.replayAll()).toEqual({});
  });
});

describe('replay never makes things worse', () => {
  it('a damaged staged copy: approval reported broken, stays pending, target not overwritten', async () => {
    await crashAt('moved:0');
    await fs.writeFile(P('.approvals/ap-1/staged/1'), 'tampered');
    const r = await svc.replay('demo');
    expect(r.broken).toEqual([{ approvalId: 'ap-1', reason: `staged copy of ${FILES.testCase} is damaged` }]);
    expect(await read(FILES.testCase)).toBe(TC_OLD);
    expect((await journal()).state).toBe('pending');
    expect(await exists('.approvals/ap-1/staged/2')).toBe(true);
  });

  it('a damaged journal: reported broken and its staged copies are kept', async () => {
    await crashAt('moved:0');
    await fs.writeFile(P('.approvals/ap-1.json'), '{"schemaVersion": 1, "to": "../../app.yaml"');
    const r = await svc.replay('demo');
    expect(r).toMatchObject({ completed: [], cleaned: [], broken: [{ approvalId: 'ap-1' }] });
    expect(await exists('.approvals/ap-1/staged/2')).toBe(true);
  });
});
