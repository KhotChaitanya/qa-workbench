import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { ApprovalService } from '../approvals/approvalService';
import { Proposals } from '../ai/proposals';
import { AiAnswers } from '../ai/aiAnswers';
import { SerialQueue } from '../ai/aiProfiles';
import { SchemaVersionGate } from '../schemaVersionGate';
import { ReleaseNotes } from './releaseNotes';
import { releaseRef } from './releaseAi';
import { ReleaseReview } from './releaseReview';

const APP = {
  schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web'],
  web: {
    baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com'],
    loginType: 'password', roles: ['viewer'], loginCheckUrl: 'https://staging.demo.example.com/me', loggedInSelector: '#avatar', exploreRole: 'viewer',
  },
} as const;
const delta = (id: string, d = 'Export to CSV') => stringify({ schemaVersion: 1, releaseId: id, items: [{ category: 'added', description: d, module: 'Reports' }] });
const IMPACT = '# Test impact\n## New tests\n- Export\n## Re-runs\n- None\n## Bug retests\n- None\n## Regression tests\n- None\n## Retire or skip\n- None\n## Security retests\n- None\n';

let root: string;
let store: FileStore;
let queue: ProjectQueue;
let approvals: ApprovalService;
let review: ReleaseReview;
let who: string | null;
let ids: number;

type Rel = { id: string; status?: string; parent?: string; review?: 'pending' | 'approved' };
const loc = (r: Rel) => `apps/demo/release-notes/${r.status === 'incoming' ? '_incoming/' : ''}2026-12-20_${r.id}`;
async function seed(list: Rel[]): Promise<void> {
  await store.writeData('releaseManifest', 'apps/demo/release-notes/manifest.yaml', {
    schemaVersion: 1,
    releases: list.map((r) => ({
      id: r.id, folder: `2026-12-20_${r.id}`, label: `Label ${r.id}`, stagingDeployedOn: '2026-12-20', status: (r.status ?? 'released') as never,
      noteType: 'delta' as const, review: r.review ?? 'pending', ...(r.parent ? { parent: r.parent } : {}),
    })),
  });
  for (const r of list) await store.writeAtomic(`${loc(r)}/raw/notes.md`, `# ${r.id}`);
}
let n = 0;
async function propose(kind: 'delta' | 'impact', release: string, text: string, extraRefs: string[] = []): Promise<{ id: string; contentHash: string }> {
  const r = await new Proposals(() => store, { newId: () => `p${++n}`, now: () => new Date(Date.UTC(2026, 11, 24, 0, n)) }).publish({
    slug: 'demo', type: kind === 'delta' ? 'release-delta' : 'test-impact', jobId: `job-${n}`, inputs: [releaseRef(release), ...extraRefs.map(releaseRef)],
    files: [{ path: kind === 'delta' ? 'delta.yaml' : 'test-impact.md', bytes: Buffer.from(text) }],
  });
  return { id: r.id, contentHash: r.contentHash };
}
const status = async (type: string, id: string) => (JSON.parse(await store.readText(`apps/demo/proposals/${type}/${id}/proposal.json`)) as { status: string }).status;
const manifest = async () => parse(await store.readText('apps/demo/release-notes/manifest.yaml')) as { releases: { id: string; review: string; folder: string; status: string }[] };
const journals = async () => {
  const dir = path.join(root, 'apps/demo/.approvals');
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  return Promise.all(names.filter((f) => f.endsWith('.json')).map(async (f) => JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')) as Record<string, unknown>));
};

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-review-'));
  store = new FileStore(root);
  await store.writeData('app', 'apps/demo/app.yaml', APP as never);
  queue = new ProjectQueue();
  approvals = new ApprovalService(queue, () => store);
  who = 'Asha QA';
  ids = 0;
  n = 0;
  review = new ReleaseReview(() => store, approvals, async () => who, { newId: () => `ap-${++ids}` });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('ReleaseReview.view', () => {
  it('shows the proposed file, the release and the version approved now', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    let v = await review.view('demo', 'delta', p.id);
    expect(v).toMatchObject({ id: p.id, kind: 'delta', releaseId: 'R1', releaseLabel: 'Label R1', status: 'pending-approval', contentHash: p.contentHash, file: 'delta.yaml', text: delta('R1'), intact: true, approvedText: null, fallback: null });
    await store.writeAtomic(`${loc({ id: 'R1' })}/delta.yaml`, 'old');
    v = await review.view('demo', 'delta', p.id);
    expect(v.approvedText).toBe('old');
  });

  it("warns when turns of the proposal's AI job were answered by a fallback model (ai-answers.json, UA-12); a failing answers store shows no warning", async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    const other = await propose('impact', 'R1', '# impact');
    const ud = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-review-ud-'));
    try {
      const answers = new AiAnswers(new FileStore(ud, { gate: new SchemaVersionGate() }), new SerialQueue(), { now: () => new Date(Date.UTC(2026, 11, 29)) });
      const withAnswers = new ReleaseReview(() => store, approvals, async () => who, { answers });
      expect((await withAnswers.view('demo', 'delta', p.id)).fallback).toBeNull();
      await answers.record(p.id, { profileId: 'p00000001', model: 'claude-sonnet-5-6', turns: 5, fallbackTurns: 2, answeredBy: { 'claude-fallback-test': 2 } });
      expect((await withAnswers.view('demo', 'delta', p.id)).fallback).toEqual({
        turns: 5,
        fallbackTurns: 2,
        warning: "2 of 5 AI turns were answered by claude-fallback-test after claude-sonnet-5-6 declined them (Anthropic's refusal fallback). Check this proposal with extra care.",
      });
      expect((await withAnswers.view('demo', 'impact', other.id)).fallback).toBeNull();
      const failing = new ReleaseReview(() => store, approvals, async () => who, { answers: { get: async () => Promise.reject(new Error('disk')) } });
      expect(await failing.view('demo', 'delta', p.id)).toMatchObject({ intact: true, fallback: null });
      // A record without fallback turns (not written today, but possible in a hand-edited file) shows no warning.
      const none = new ReleaseReview(() => store, approvals, async () => who, {
        answers: { get: async () => ({ at: '2026-12-29T00:00:00.000Z', profileId: 'p00000001', model: 'm', turns: 3, fallbackTurns: 0, answeredBy: {} }) },
      });
      expect((await none.view('demo', 'delta', p.id)).fallback).toBeNull();
    } finally {
      await fs.rm(ud, { recursive: true, force: true });
    }
  });

  it('a hotfix proposal belongs to the hotfix (first ref), not to its parent', async () => {
    await seed([{ id: 'R1' }, { id: 'HF', parent: 'R1' }]);
    const p = await propose('delta', 'HF', delta('HF'), ['R1']);
    expect(await review.view('demo', 'delta', p.id)).toMatchObject({ releaseId: 'HF', releaseLabel: 'Label HF' });
  });

  it('an approved file that cannot be read is an error, not "nothing approved"', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    await fs.mkdir(path.join(root, loc({ id: 'R1' }), 'delta.yaml'), { recursive: true });
    await expect(review.view('demo', 'delta', p.id)).rejects.toThrow();
  });

  it('refuses a proposal.json that names another id than its folder', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    const f = `apps/demo/proposals/release-delta/${p.id}/proposal.json`;
    await store.writeAtomic(f, (await store.readText(f)).replace(`"id": "${p.id}"`, '"id": "other"'));
    await expect(review.view('demo', 'delta', p.id)).rejects.toThrow('The proposal record does not match its folder.');
  });

  it('reports a proposal whose file changed after the job', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    await store.writeAtomic(`apps/demo/proposals/release-delta/${p.id}/delta.yaml`, delta('R1', 'edited'));
    expect((await review.view('demo', 'delta', p.id)).intact).toBe(false);
  });

  it('refuses unknown, mismatched or malformed proposals', async () => {
    await seed([{ id: 'R1' }]);
    await expect(review.view('demo', 'delta', 'nope')).rejects.toThrow('No such proposal.');
    await expect(review.view('demo', 'delta', '../x')).rejects.toThrow('Invalid proposal id.');
    const p = await propose('impact', 'R1', IMPACT);
    await expect(review.view('demo', 'delta', p.id)).rejects.toThrow('No such proposal.'); // other kind's folder
    const two = await new Proposals(() => store, { newId: () => 'two' }).publish({ slug: 'demo', type: 'release-delta', jobId: 'j', inputs: [releaseRef('R1')], files: [{ path: 'delta.yaml', bytes: Buffer.from('a') }, { path: 'x.md', bytes: Buffer.from('b') }] });
    await expect(review.view('demo', 'delta', two.id)).rejects.toThrow('The proposal should hold exactly delta.yaml.');
    const gone = await propose('delta', 'R9', delta('R9'));
    await expect(review.view('demo', 'delta', gone.id)).rejects.toThrow('no longer in the manifest');
  });
});

describe('ReleaseReview.decide (FR-03 US-RN-02, FRS §3.6)', () => {
  it('approve: places delta.yaml, marks the proposal approved and the release reviewed, in one journaled approval', async () => {
    await seed([{ id: 'R1' }, { id: 'R2' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved', note: '  looks right  ' })).toEqual({ ok: true });
    expect(await store.readText(`${loc({ id: 'R1' })}/delta.yaml`)).toBe(delta('R1'));
    expect(await status('release-delta', p.id)).toBe('approved');
    const m = await manifest();
    expect(m.releases.map((r) => [r.id, r.review])).toEqual([['R1', 'approved'], ['R2', 'pending']]);
    const [j] = await journals();
    expect(j).toMatchObject({ approvalId: 'ap-1', itemType: 'release-delta', itemId: p.id, contentHash: p.contentHash, decision: 'approved', by: 'Asha QA', note: 'looks right', state: 'applied' });
    expect((j!.files as { to: string }[]).map((f) => f.to)).toEqual(['release-notes/2026-12-20_R1/delta.yaml', `proposals/release-delta/${p.id}/proposal.json`, 'release-notes/manifest.yaml']);
    expect(await fs.readdir(path.join(root, 'apps/demo/.approvals'))).toEqual(['ap-1.json']);
  });

  it('a newer approval replaces the file and supersedes the other proposals of that release and kind only', async () => {
    await seed([{ id: 'R1' }, { id: 'R2' }, { id: 'HF', parent: 'R1' }]);
    const a = await propose('delta', 'R1', delta('R1', 'first'));
    const b = await propose('delta', 'R1', delta('R1', 'second'));
    const c = await propose('delta', 'R1', delta('R1', 'third'));
    const other = await propose('delta', 'R2', delta('R2'));
    const hotfix = await propose('delta', 'HF', delta('HF'), ['R1']);
    const imp = await propose('impact', 'R1', IMPACT);
    expect(await review.decide('demo', { kind: 'delta', proposalId: a.id, contentHash: a.contentHash, decision: 'approved' })).toEqual({ ok: true });
    expect([await status('release-delta', b.id), await status('release-delta', c.id)]).toEqual(['superseded', 'superseded']);
    expect([await status('release-delta', other.id), await status('release-delta', hotfix.id), await status('test-impact', imp.id)]).toEqual(['pending-approval', 'pending-approval', 'pending-approval']);

    const d = await propose('delta', 'R1', delta('R1', 'fourth'));
    expect(await review.decide('demo', { kind: 'delta', proposalId: d.id, contentHash: d.contentHash, decision: 'approved' })).toEqual({ ok: true });
    expect(await store.readText(`${loc({ id: 'R1' })}/delta.yaml`)).toBe(delta('R1', 'fourth'));
    expect([await status('release-delta', a.id), await status('release-delta', d.id)]).toEqual(['superseded', 'approved']);
    // The release was already reviewed: the manifest is not rewritten.
    const [, second] = (await journals()).sort((x, y) => String(x.approvalId).localeCompare(String(y.approvalId)));
    expect((second!.files as { to: string }[]).map((f) => f.to)).toEqual(['release-notes/2026-12-20_R1/delta.yaml', `proposals/release-delta/${d.id}/proposal.json`, `proposals/release-delta/${a.id}/proposal.json`]);
  });

  it('places the file in the incoming folder of an incoming release', async () => {
    await seed([{ id: 'IN', status: 'incoming' }]);
    const p = await propose('delta', 'IN', delta('IN'));
    expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: true });
    expect(await store.readText('apps/demo/release-notes/_incoming/2026-12-20_IN/delta.yaml')).toBe(delta('IN'));
  });

  it('builds the files inside the queue: a status change queued first moves the folder, the approval follows it', async () => {
    await seed([{ id: 'IN', status: 'incoming' }]);
    const p = await propose('delta', 'IN', delta('IN'));
    const notes = new ReleaseNotes(() => store, async () => null, queue);
    const moved = notes.setStatus({ slug: 'demo', id: 'IN', status: 'on-staging', stagingDeployedOn: '2026-12-22' });
    const decided = review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' });
    await moved;
    expect(await decided).toEqual({ ok: true });
    expect(await store.readText('apps/demo/release-notes/2026-12-22_IN/delta.yaml')).toBe(delta('IN'));
    expect(await store.exists('apps/demo/release-notes/_incoming/2026-12-20_IN')).toBe(false);
    expect((await manifest()).releases[0]).toMatchObject({ status: 'on-staging', review: 'approved' });
  });

  it('approves test-impact.md only while the release has approved changes', async () => {
    await seed([{ id: 'R1', review: 'approved' }]);
    const p = await propose('impact', 'R1', IMPACT);
    expect(await review.decide('demo', { kind: 'impact', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: false, conflict: false, error: '"Label R1" has no approved changes (delta.yaml) any more.' });
    await store.writeAtomic(`${loc({ id: 'R1' })}/delta.yaml`, delta('R1'));
    const before = await store.readText('apps/demo/release-notes/manifest.yaml');
    expect(await review.decide('demo', { kind: 'impact', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: true });
    expect(await store.readText(`${loc({ id: 'R1' })}/test-impact.md`)).toBe(IMPACT);
    expect(await store.readText('apps/demo/release-notes/manifest.yaml')).toBe(before);
  });

  it('reject: only the proposal changes', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    const q = await propose('delta', 'R1', delta('R1', 'other'));
    const before = await store.readText('apps/demo/release-notes/manifest.yaml');
    expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'rejected', note: 'wrong module' })).toEqual({ ok: true });
    expect([await status('release-delta', p.id), await status('release-delta', q.id)]).toEqual(['rejected', 'pending-approval']);
    expect(await store.exists(`${loc({ id: 'R1' })}/delta.yaml`)).toBe(false);
    expect(await store.readText('apps/demo/release-notes/manifest.yaml')).toBe(before);
    expect((await journals())[0]).toMatchObject({ decision: 'rejected', note: 'wrong module' });
  });

  it('"changed since proposal": another hash than the one shown is a conflict and changes nothing', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: 'a'.repeat(64), decision: 'approved' })).toEqual({ ok: false, conflict: true });
    expect(await status('release-delta', p.id)).toBe('pending-approval');
    expect(await store.exists(`${loc({ id: 'R1' })}/delta.yaml`)).toBe(false);
    expect(await journals()).toEqual([]);
  });

  it('a decided proposal cannot be decided again', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'rejected' });
    expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: false, conflict: false, error: 'This proposal was already rejected.' });
    expect(await store.exists(`${loc({ id: 'R1' })}/delta.yaml`)).toBe(false);
  });

  it('needs the QA identity from Settings', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    for (const name of [null, '   ']) {
      who = name;
      expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: false, conflict: false, error: 'Set your name in Settings (QA identity) before reviewing proposals.' });
    }
    expect(await status('release-delta', p.id)).toBe('pending-approval');
  });

  it('a proposal changed after the job can be rejected, never approved', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    await store.writeAtomic(`apps/demo/proposals/release-delta/${p.id}/delta.yaml`, delta('R1', 'edited'));
    const r = await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' });
    expect(r).toMatchObject({ ok: false, conflict: false });
    expect((r as { error: string }).error).toMatch(/changed after the AI job wrote them/);
    expect(await store.exists(`${loc({ id: 'R1' })}/delta.yaml`)).toBe(false);
    expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'rejected' })).toEqual({ ok: true });
  });

  it('refuses when the release left the manifest or the target was changed meanwhile', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    await seed([{ id: 'R2' }]);
    expect(await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: false, conflict: false, error: 'The release this proposal is for is no longer in the manifest.' });
    expect(await review.decide('demo', { kind: 'delta', proposalId: 'bad/id', contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: false, conflict: false, error: 'Invalid proposal id.' });
    expect(await review.decide('demo', { kind: 'delta', proposalId: 'p999', contentHash: p.contentHash, decision: 'approved' })).toEqual({ ok: false, conflict: false, error: 'No such proposal.' });
  });

  it('a damaged manifest refuses the approval and is left as it is', async () => {
    await seed([{ id: 'R1' }]);
    const p = await propose('delta', 'R1', delta('R1'));
    await store.writeAtomic('apps/demo/release-notes/manifest.yaml', 'schemaVersion: 1\nreleases: [');
    const r = await review.decide('demo', { kind: 'delta', proposalId: p.id, contentHash: p.contentHash, decision: 'approved' });
    expect((r as { error: string }).error).toMatch(/^release-notes\/manifest\.yaml cannot be read/);
    expect(await store.readText('apps/demo/release-notes/manifest.yaml')).toBe('schemaVersion: 1\nreleases: [');
  });
});

describe('approval targets for releases', () => {
  const req = (to: string) => ({ approvalId: `t${++ids}`, itemType: 'release-delta' as const, itemId: 'x', contentHash: 'a'.repeat(64), decision: 'approved' as const, by: 'A', files: [{ to, text: 'x', expectedHash: null }] });
  it('allows delta.yaml and test-impact.md of a release folder (incoming too) and the manifest only', async () => {
    for (const to of ['release-notes/R/test-impact.md', 'release-notes/_incoming/R/test-impact.md']) expect(await approvals.apply('demo', req(to))).toEqual({ ok: true });
    for (const to of ['release-notes/_incoming/delta.yaml', 'release-notes/_incoming/test-impact.md', 'release-notes/R/raw/delta.yaml', 'release-notes/R/notes.md', 'release-notes/a/b/c/delta.yaml', 'release-notes/other.yaml']) {
      expect(await approvals.apply('demo', req(to)), to).toEqual({ ok: false, errors: [`"${to}" cannot be edited here`] });
    }
    // The manifest is schema-checked like any data file.
    expect((await approvals.apply('demo', req('release-notes/manifest.yaml'))) as { errors: string[] }).toMatchObject({ ok: false });
  });
});
