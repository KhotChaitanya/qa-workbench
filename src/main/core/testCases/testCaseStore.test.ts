import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ApprovalService } from '../approvals/approvalService';
import { EditorSaves, hashText, ProjectQueue } from '../approvals/projectQueue';
import { codeOf, idPrefix, TestCaseStore, TRANSITIONS, type CaseStatus, type NewCase } from './testCaseStore';

let root: string;
let store: FileStore;
let queue: ProjectQueue;
let cases: TestCaseStore;
let changed: string[];
let t: number;

const input = (over: Partial<NewCase> = {}): NewCase => ({ title: 'Login works', module: 'Login', platforms: ['web'], steps: [{ action: 'Open login', expected: 'Form shown' }], priority: 'P2', ...over });
const tc = (id: string, status: CaseStatus = 'draft', extra: object = {}) =>
  stringify({ schemaVersion: 1, id, title: `Case ${id}`, module: 'Login', platforms: ['web'], steps: [{ action: 'a', expected: 'b' }], priority: 'P2', status, ...extra });
const APP = 'schemaVersion: 1\nname: Demo\nslug: demo\nplatforms: [web]\nweb:\n  baseUrls: {main: "https://staging.demo.example.com"}\n  allowedDomains: [staging.demo.example.com]\n  loginType: password\n  roles: [viewer, admin]\n  loginCheckUrl: "https://staging.demo.example.com/me"\n  loggedInSelector: "#avatar"\n  exploreRole: viewer\n';
const put = (rel: string, text: string) => store.writeAtomic(`apps/demo/${rel}`, text);
const read = (rel: string) => store.readText(`apps/demo/${rel}`);
const hashOf = async (id: string) => hashText(await read(`test-cases/${id}.yaml`));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-tc-'));
  store = new FileStore(root);
  queue = new ProjectQueue();
  changed = [];
  t = 0;
  await store.writeAtomic('apps/demo/app.yaml', APP);
  cases = new TestCaseStore(() => store, queue, new ApprovalService(queue, () => store), (s) => changed.push(s), {
    now: () => new Date(Date.UTC(2026, 11, 28, 9, t++)),
    newApprovalId: () => `ap-${t}`,
  });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('ids (FR-06 US-TD-02 AC2)', () => {
  it('TC-<APP>-<MODULE>-<NNN> from the slug and module', () => {
    expect(codeOf('Zahlungsübersicht / Konto', 30)).toBe('ZAHLUNGSUBERSICHTKONTO');
    expect(idPrefix('shop-web', 'User profile')).toBe('TC-SHOPWEB-USERPROFILE');
    expect(idPrefix('a-very-long-project-slug', 'An extremely long module name')).toBe('TC-AVERYLONGP-ANEXTREMELYL');
    expect(idPrefix('demo', '—')).toBe('TC-DEMO-GEN');
  });

  it('creates drafts with the next number per prefix, above existing files', async () => {
    const a = await cases.create('demo', input(), 'Asha');
    expect(a.id).toBe('TC-DEMO-LOGIN-001');
    await put('test-cases/TC-DEMO-LOGIN-007.yaml', tc('TC-DEMO-LOGIN-007'));
    expect((await cases.create('demo', input(), 'Asha')).id).toBe('TC-DEMO-LOGIN-008');
    expect((await cases.create('demo', input({ module: 'Payments' }), 'Asha')).id).toBe('TC-DEMO-PAYMENTS-001');
    const saved = parse(await read('test-cases/TC-DEMO-LOGIN-001.yaml')) as Record<string, unknown>;
    expect(saved).toMatchObject({ schemaVersion: 1, id: 'TC-DEMO-LOGIN-001', title: 'Login works', status: 'draft', history: [{ at: '2026-12-28T09:00:00.000Z', by: 'Asha', change: 'created as draft' }] });
    expect(a.hash).toBe(await hashOf('TC-DEMO-LOGIN-001'));
    expect(parse(await read('.test-case-ids.yaml'))).toEqual({ 'TC-DEMO-LOGIN': 8, 'TC-DEMO-PAYMENTS': 1 });
    expect(changed).toEqual(['demo', 'demo', 'demo']);
  });

  it('new files leave out empty optional fields', async () => {
    await cases.create('demo', input({ tags: [], preconditions: [], needsHuman: false, bugRefs: ['BUG-1'] }), 'Asha');
    const d = parse(await read('test-cases/TC-DEMO-LOGIN-001.yaml')) as Record<string, unknown>;
    expect(Object.keys(d)).toEqual(['schemaVersion', 'id', 'title', 'module', 'platforms', 'steps', 'priority', 'bugRefs', 'status', 'history']);
  });

  it('never reuses the id of a deleted case', async () => {
    await cases.create('demo', input(), 'Asha');
    await cases.create('demo', input(), 'Asha');
    await fs.rm(path.join(root, 'apps/demo/test-cases/TC-DEMO-LOGIN-002.yaml'));
    expect((await cases.create('demo', input(), 'Asha')).id).toBe('TC-DEMO-LOGIN-003');
  });

  it('a damaged id record is rebuilt from the files; foreign entries are ignored', async () => {
    await put('test-cases/TC-DEMO-LOGIN-004.yaml', tc('TC-DEMO-LOGIN-004'));
    await put('.test-case-ids.yaml', 'TC-DEMO-LOGIN: [');
    expect((await cases.create('demo', input(), 'Asha')).id).toBe('TC-DEMO-LOGIN-005');
    await put('.test-case-ids.yaml', 'TC-DEMO-LOGIN: 9\nbad key: 50\nTC-DEMO-PAYMENTS: -3\nTC-DEMO-X: 1.5\n');
    expect((await cases.create('demo', input(), 'Asha')).id).toBe('TC-DEMO-LOGIN-010');
    expect((await cases.create('demo', input({ module: 'Payments' }), 'Asha')).id).toBe('TC-DEMO-PAYMENTS-001');
    await put('.test-case-ids.yaml', '- 1\n');
    await put('test-cases/TC-DEMO-LOGIN-010.yaml', tc('TC-DEMO-LOGIN-010'));
    expect((await cases.create('demo', input(), 'Asha')).id).toBe('TC-DEMO-LOGIN-011');
    await put('.test-case-ids.yaml', '');
    await put('test-cases/TC-DEMO-LOGIN-011.yaml', tc('TC-DEMO-LOGIN-011'));
    expect((await cases.create('demo', input(), 'Asha')).id).toBe('TC-DEMO-LOGIN-012');
  });

  it('an invalid case is refused and no number is used up', async () => {
    await expect(cases.create('demo', input({ steps: [] }), 'Asha')).rejects.toThrow(/not valid/);
    expect(await store.exists('apps/demo/.test-case-ids.yaml')).toBe(false);
    expect((await cases.create('demo', input(), 'Asha')).id).toBe('TC-DEMO-LOGIN-001');
  });

  it('the editor and approvals cannot write the id record', async () => {
    const editor = new EditorSaves(queue, () => store);
    await expect(editor.save('demo', '.test-case-ids.yaml', null, 'x: 1')).rejects.toThrow(/cannot be edited here/);
    const r = await new ApprovalService(queue, () => store).apply('demo', { approvalId: 'x1', itemType: 'test-case', itemId: 'x', contentHash: 'a'.repeat(64), decision: 'approved', by: 'A', files: [{ to: '.test-case-ids.yaml', text: 'x: 1', expectedHash: null }] });
    expect(r).toEqual({ ok: false, errors: ['".test-case-ids.yaml" cannot be edited here'] });
  });
});

describe('list and get', () => {
  it('lists valid cases by id and reports unusable files', async () => {
    await put('test-cases/TC-DEMO-LOGIN-002.yaml', tc('TC-DEMO-LOGIN-002', 'approved', { role: 'viewer', tags: ['smoke'], requirementRefs: ['FR-1'], releaseRefs: ['R1'], needsHuman: true }));
    await put('test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001'));
    await put('test-cases/TC-DEMO-LOGIN-003.yaml', tc('TC-DEMO-LOGIN-009'));
    await put('test-cases/TC-DEMO-LOGIN-004.yaml', 'title: [');
    await put('test-cases/notes.txt', 'x');
    const r = await cases.list('demo');
    expect(r.cases.map((c) => c.id)).toEqual(['TC-DEMO-LOGIN-001', 'TC-DEMO-LOGIN-002']);
    expect(r.cases[1]).toEqual({ id: 'TC-DEMO-LOGIN-002', title: 'Case TC-DEMO-LOGIN-002', module: 'Login', priority: 'P2', status: 'approved', platforms: ['web'], role: 'viewer', tags: ['smoke'], requirementRefs: ['FR-1'], releaseRefs: ['R1'], needsHuman: true, hash: await hashOf('TC-DEMO-LOGIN-002') });
    expect(r.cases[0]).toMatchObject({ role: null, tags: [], requirementRefs: [], releaseRefs: [], needsHuman: false });
    expect(r.problems.map((p) => p.file)).toEqual(['test-cases/TC-DEMO-LOGIN-003.yaml', 'test-cases/TC-DEMO-LOGIN-004.yaml']);
    expect(r.problems[0]!.error).toBe('id "TC-DEMO-LOGIN-009" does not match the file name');
    expect(r.problems[1]!.error).toMatch(/^\/ not valid YAML: /);
    expect(await cases.list('other')).toEqual({ cases: [], problems: [] });
  });

  it('get returns the case, its text and hash', async () => {
    await put('test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001'));
    const g = await cases.get('demo', 'TC-DEMO-LOGIN-001');
    expect(g.testCase.title).toBe('Case TC-DEMO-LOGIN-001');
    expect(g.text).toBe(tc('TC-DEMO-LOGIN-001'));
    expect(g.hash).toBe(hashText(g.text));
    await expect(cases.get('demo', 'TC-DEMO-LOGIN-002')).rejects.toThrow('No test case TC-DEMO-LOGIN-002.');
    await expect(cases.get('demo', '../app')).rejects.toThrow('Invalid test case id.');
    await put('test-cases/TC-DEMO-LOGIN-003.yaml', 'x: 1');
    await expect(cases.get('demo', 'TC-DEMO-LOGIN-003')).rejects.toThrow(/is not a valid test case/);
  });
});

describe('lifecycle (FR-06 US-TD-02 AC3)', () => {
  const ID = 'TC-DEMO-LOGIN-001';
  const move = async (to: CaseStatus, o: { note?: string; actor?: 'user' | 'system'; by?: string; hash?: string } = {}) =>
    cases.transition('demo', { id: ID, to, expectedHash: o.hash ?? (await hashOf(ID)), by: o.by ?? 'Asha', ...(o.note ? { note: o.note } : {}), ...(o.actor ? { actor: o.actor } : {}) });
  const statusOf = async () => (parse(await read(`test-cases/${ID}.yaml`)) as { status: string }).status;

  it('approve is a journaled approval with a history entry; comments are kept', async () => {
    await put(`test-cases/${ID}.yaml`, `# reviewed with the PO\n${tc(ID).replace('platforms:\n  - web\n', 'platforms: [web]\n')}history:\n  - at: 2026-12-01T00:00:00Z\n    by: Imported\n    change: created\n`);
    const before = await hashOf(ID);
    const r = await move('approved', { note: ' ok ' });
    expect(r).toEqual({ ok: true, hash: await hashOf(ID) });
    const text = await read(`test-cases/${ID}.yaml`);
    expect(text.startsWith('# reviewed with the PO\n')).toBe(true);
    expect(text).toContain('platforms: [web]\n');
    expect(parse(text)).toMatchObject({ status: 'approved', history: [{ by: 'Imported' }, { by: 'Asha', change: 'status draft -> approved: ok' }] });
    const journal = JSON.parse(await read('.approvals/ap-0.json')) as Record<string, unknown>;
    expect(journal).toMatchObject({ itemType: 'test-case', itemId: ID, contentHash: before, decision: 'approved', by: 'Asha', note: 'ok', state: 'applied' });
  });

  it('other changes are queued writes (no journal) and add history', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID, 'approved'));
    expect((await move('retired', { note: 'flow removed' })).ok).toBe(true);
    expect(await statusOf()).toBe('retired');
    expect((await move('draft')).ok).toBe(true);
    expect(await statusOf()).toBe('draft');
    expect(await store.exists('apps/demo/.approvals')).toBe(false);
    expect((parse(await read(`test-cases/${ID}.yaml`)) as { history: { change: string }[] }).history.map((h) => h.change)).toEqual(['status approved -> retired: flow removed', 'status retired -> draft']);
    expect(changed).toEqual(['demo', 'demo']);
  });

  it('follows the transition table', async () => {
    // FRS FR-06 US-TD-02 AC3, written out here so the test does not read the code's own table.
    expect(TRANSITIONS).toEqual({
      draft: ['approved', 'retired'],
      approved: ['draft', 'automated', 'stale', 'retired'],
      automated: ['approved', 'stale', 'retired'],
      stale: ['draft', 'approved', 'retired'],
      retired: ['draft'],
    });
    const all: CaseStatus[] = ['draft', 'approved', 'automated', 'stale', 'retired'];
    for (const from of all) {
      for (const to of all) {
        await put(`test-cases/${ID}.yaml`, tc(ID, from));
        const r = await move(to, { actor: 'system' });
        const allowed = TRANSITIONS[from].includes(to);
        expect(r.ok, `${from} -> ${to}`).toBe(allowed);
        if (!allowed) expect(r).toEqual({ ok: false, conflict: false, error: `A ${from} case cannot become ${to}.` });
        expect(await statusOf()).toBe(allowed ? to : from);
      }
    }
  });

  it('automated and stale are set by the app only', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID, 'approved'));
    expect(await move('automated')).toEqual({ ok: false, conflict: false, error: 'Only the app sets a case to automated.' });
    expect(await move('stale')).toEqual({ ok: false, conflict: false, error: 'Only the app sets a case to stale.' });
    expect((await move('stale', { actor: 'system', by: 'QA Workbench', note: 'requirement FR-1 changed' })).ok).toBe(true);
    expect((await move('approved')).ok).toBe(true); // re-approved after checking
  });

  it('a case changed since it was shown is a conflict; nothing is written', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID));
    const old = await hashOf(ID);
    await put(`test-cases/${ID}.yaml`, tc(ID, 'draft', { title: 'Edited' }));
    expect(await move('approved', { hash: old })).toEqual({ ok: false, conflict: true });
    expect(await move('retired', { hash: old })).toEqual({ ok: false, conflict: true });
    expect(await statusOf()).toBe('draft');
    expect(await store.exists('apps/demo/.approvals')).toBe(false);
  });

  it('refuses a missing case, a bad id, no approver, and a result that would be invalid', async () => {
    expect(await cases.transition('demo', { id: ID, to: 'retired', expectedHash: 'a'.repeat(64), by: 'A' })).toEqual({ ok: false, conflict: false, error: `No test case ${ID}.` });
    expect(await cases.transition('demo', { id: ID, to: 'approved', expectedHash: 'a'.repeat(64), by: 'A' })).toEqual({ ok: false, conflict: false, error: `No test case ${ID}.` });
    expect(await cases.transition('demo', { id: '../x', to: 'retired', expectedHash: 'a'.repeat(64), by: 'A' })).toEqual({ ok: false, conflict: false, error: 'Invalid test case id.' });
    await put(`test-cases/${ID}.yaml`, tc(ID));
    expect(await move('approved', { by: '  ' })).toEqual({ ok: false, conflict: false, error: 'Set your name in Settings (QA identity) first.' });
    const r = await move('retired', { note: 'x'.repeat(2100) });
    expect(r).toMatchObject({ ok: false, conflict: false });
    expect((r as { error: string }).error).toMatch(/would not be valid/);
    expect(await statusOf()).toBe('draft');
  });

  it('a status change waits for an editor save queued before it, then sees the conflict', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID));
    const shown = await hashOf(ID);
    const editor = new EditorSaves(queue, () => store);
    const save = editor.save('demo', `test-cases/${ID}.yaml`, shown, tc(ID, 'draft', { title: 'Saved first' }));
    const approve = cases.transition('demo', { id: ID, to: 'approved', expectedHash: shown, by: 'A' });
    expect((await save).ok).toBe(true);
    expect(await approve).toEqual({ ok: false, conflict: true });
    expect(await statusOf()).toBe('draft');
  });
});

describe('editing (F2-04b, FRS §3.6)', () => {
  const ID = 'TC-DEMO-LOGIN-001';
  const fields = (over: Partial<NewCase> = {}): NewCase => ({ title: `Case ${ID}`, module: 'Login', platforms: ['web'], steps: [{ action: 'a', expected: 'b' }], priority: 'P2', ...over });
  const edit = async (f: NewCase, o: { hash?: string; by?: string; id?: string } = {}) =>
    cases.update('demo', { id: o.id ?? ID, expectedHash: o.hash ?? (await hashOf(ID)), fields: f, by: o.by ?? 'Asha' });
  const data = async () => parse(await read(`test-cases/${ID}.yaml`)) as Record<string, unknown> & { history?: { change: string; by: string }[] };

  it('saves the changed fields in place, keeps comments and records what changed', async () => {
    await put(`test-cases/${ID}.yaml`, `# from the workshop\n${tc(ID)}`);
    const r = await edit(fields({ title: 'Login with a valid password', steps: [{ action: 'Open login', expected: 'Form' }, { action: 'Submit', expected: 'Home shown' }], tags: ['smoke'], role: 'viewer' }));
    expect(r).toEqual({ ok: true, hash: await hashOf(ID), status: 'draft' });
    const text = await read(`test-cases/${ID}.yaml`);
    expect(text.startsWith('# from the workshop\n')).toBe(true);
    expect(await data()).toMatchObject({ id: ID, status: 'draft', title: 'Login with a valid password', role: 'viewer', tags: ['smoke'], history: [{ by: 'Asha', change: 'edited title, role, steps, tags' }] });
    expect(changed).toEqual(['demo']);
  });

  it('editing an approved, automated or stale case returns it to draft', async () => {
    for (const status of ['approved', 'automated', 'stale'] as const) {
      await put(`test-cases/${ID}.yaml`, tc(ID, status, { scriptRefs: ['tests/web/login.spec.ts'] }));
      const r = await edit(fields({ priority: 'P1' }));
      expect(r).toMatchObject({ ok: true, status: 'draft' });
      const d = await data();
      expect(d).toMatchObject({ status: 'draft', priority: 'P1', scriptRefs: ['tests/web/login.spec.ts'] });
      expect(d.history!.at(-1)!.change).toBe(`edited priority; status ${status} -> draft`);
    }
  });

  it('unchanged input writes nothing; app-owned fields are never taken from the input', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID, 'approved', { scriptRefs: ['tests/a.spec.ts'] }));
    const before = await read(`test-cases/${ID}.yaml`);
    const sneaky = { ...fields(), scriptRefs: ['tests/evil.spec.ts'], status: 'automated', id: 'TC-DEMO-LOGIN-999', history: [] } as unknown as NewCase;
    expect(await edit(sneaky)).toEqual({ ok: true, hash: hashText(before), status: 'approved' });
    expect(await read(`test-cases/${ID}.yaml`)).toBe(before);
    // What the editor sends for absent fields: empty lists and false.
    const asSent = fields({ tags: [], preconditions: [], testData: [], requirementRefs: [], releaseRefs: [], bugRefs: [], needsHuman: false });
    expect(await edit(asSent)).toEqual({ ok: true, hash: hashText(before), status: 'approved' });
    expect(await read(`test-cases/${ID}.yaml`)).toBe(before);
    expect(changed).toEqual([]);
  });

  it('empty optional fields are removed; needsHuman false is the default', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID, 'draft', { role: 'admin', tags: ['x'], needsHuman: true, preconditions: ['Logged out'] }));
    expect((await edit(fields({ tags: [], preconditions: [], needsHuman: false }))).ok).toBe(true);
    const d = await data();
    expect(['role', 'tags', 'needsHuman', 'preconditions'].filter((k) => k in d)).toEqual([]);
    expect(d.history!.at(-1)!.change).toBe('edited role, preconditions, tags, needsHuman');
  });

  it('a case changed since it was opened is a conflict; nothing is written', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID));
    const old = await hashOf(ID);
    await put(`test-cases/${ID}.yaml`, tc(ID, 'draft', { title: 'Someone else' }));
    expect(await edit(fields({ title: 'Mine' }), { hash: old })).toEqual({ ok: false, conflict: true });
    expect((await data()).title).toBe('Someone else');
  });

  it('refuses retired cases, invalid content, foreign roles and platforms, unknown cases', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID, 'retired'));
    expect(await edit(fields({ title: 'x' }))).toEqual({ ok: false, conflict: false, error: 'A retired case cannot be edited. Restore it as a draft first.' });
    await put(`test-cases/${ID}.yaml`, tc(ID));
    const before = await read(`test-cases/${ID}.yaml`);
    const bad = await edit(fields({ steps: [] }));
    expect(bad).toMatchObject({ ok: false, conflict: false });
    expect((bad as { error: string }).error).toMatch(/^The test case is not valid: \/steps/);
    expect(await edit(fields({ role: 'owner' }))).toEqual({ ok: false, conflict: false, error: '"owner" is not a role of this project (viewer, admin).' });
    expect(await edit(fields({ platforms: ['web', 'android'] }))).toEqual({ ok: false, conflict: false, error: 'This project does not test on android.' });
    expect(await read(`test-cases/${ID}.yaml`)).toBe(before);
    expect(await edit(fields(), { id: 'TC-DEMO-LOGIN-404', hash: 'a'.repeat(64) })).toEqual({ ok: false, conflict: false, error: 'No test case TC-DEMO-LOGIN-404.' });
    expect(await edit(fields(), { id: '../app', hash: 'a'.repeat(64) })).toEqual({ ok: false, conflict: false, error: 'Invalid test case id.' });
    expect(await edit(fields({ title: 'x' }), { by: ' ' })).toEqual({ ok: false, conflict: false, error: 'Set your name in Settings (QA identity) first.' });
  });

  it('create applies the same project checks', async () => {
    await expect(cases.create('demo', input({ role: 'owner' }), 'Asha')).rejects.toThrow('"owner" is not a role of this project (viewer, admin).');
    await expect(cases.create('demo', input({ platforms: ['android'] }), 'Asha')).rejects.toThrow('This project does not test on android.');
    await expect(cases.create('nope', input(), 'Asha')).rejects.toThrow('No project "nope".');
    // A project without web roles (Android only) accepts any valid role.
    await store.writeAtomic('apps/droid/app.yaml', 'schemaVersion: 1\nname: Droid\nslug: droid\nplatforms: [android]\nandroid:\n  packageName: com.example.staging\n  stagingCheck: {versionNamePattern: "-staging$"}\n');
    expect((await cases.create('droid', input({ platforms: ['android'], role: 'tester' }), 'Asha')).id).toBe('TC-DROID-LOGIN-001');
    expect(await store.exists('apps/demo/.test-case-ids.yaml')).toBe(false);
  });

  it('an edit queued after an approval sees the approved file and conflicts', async () => {
    await put(`test-cases/${ID}.yaml`, tc(ID));
    const shown = await hashOf(ID);
    const approve = cases.transition('demo', { id: ID, to: 'approved', expectedHash: shown, by: 'A' });
    const save = cases.update('demo', { id: ID, expectedHash: shown, fields: fields({ title: 'late' }), by: 'B' });
    expect((await approve).ok).toBe(true);
    expect(await save).toEqual({ ok: false, conflict: true });
    expect((await data()).status).toBe('approved');
  });
});

describe('bulk approve and reject (F2-04c, FRS FR-06 US-TD-02 AC4)', () => {
  const ids = ['TC-DEMO-LOGIN-001', 'TC-DEMO-LOGIN-002', 'TC-DEMO-LOGIN-003', 'TC-DEMO-LOGIN-004'];
  const statusOf = async (id: string) => (parse(await read(`test-cases/${id}.yaml`)) as { status: string }).status;
  const items = async (list: string[]) => Promise.all(list.map(async (id) => ({ id, expectedHash: await hashOf(id) })));

  it('approves each case as its own journaled approval; others still go when one fails', async () => {
    await put(`test-cases/${ids[0]}.yaml`, tc(ids[0]!));
    await put(`test-cases/${ids[1]}.yaml`, tc(ids[1]!, 'stale'));
    await put(`test-cases/${ids[2]}.yaml`, tc(ids[2]!, 'retired'));
    await put(`test-cases/${ids[3]}.yaml`, tc(ids[3]!));
    const list = await items(ids);
    list[3]!.expectedHash = 'a'.repeat(64); // changed since the list was loaded
    const r = await cases.bulk('demo', { to: 'approved', items: list, by: 'Asha', note: 'sprint review' });
    expect(r).toEqual([
      { id: ids[0], result: { ok: true, hash: await hashOf(ids[0]!) } },
      { id: ids[1], result: { ok: true, hash: await hashOf(ids[1]!) } },
      { id: ids[2], result: { ok: false, conflict: false, error: 'A retired case cannot become approved.' } },
      { id: ids[3], result: { ok: false, conflict: true } },
    ]);
    expect(await Promise.all(ids.map(statusOf))).toEqual(['approved', 'approved', 'retired', 'draft']);
    const journals = (await fs.readdir(path.join(root, 'apps/demo/.approvals'))).filter((f) => f.endsWith('.json'));
    expect(journals).toHaveLength(2);
    const items0 = await Promise.all(journals.map(async (f) => (JSON.parse(await read(`.approvals/${f}`)) as { itemId: string; note: string }).itemId));
    expect(items0.sort()).toEqual([ids[0], ids[1]]);
  });

  it('reject retires each case with the note in its history', async () => {
    for (const id of ids.slice(0, 2)) await put(`test-cases/${id}.yaml`, tc(id, 'approved'));
    const r = await cases.bulk('demo', { to: 'retired', items: await items(ids.slice(0, 2)), by: 'Asha', note: 'duplicates of TC-DEMO-LOGIN-009' });
    expect(r.every((x) => x.result.ok)).toBe(true);
    for (const id of ids.slice(0, 2)) {
      const d = parse(await read(`test-cases/${id}.yaml`)) as { status: string; history: { change: string }[] };
      expect(d.status).toBe('retired');
      expect(d.history.at(-1)!.change).toBe('status approved -> retired: duplicates of TC-DEMO-LOGIN-009');
    }
    expect(await store.exists('apps/demo/.approvals')).toBe(false);
  });

  it('refuses more than the limit and duplicates before changing anything', async () => {
    await put(`test-cases/${ids[0]}.yaml`, tc(ids[0]!));
    const one = await items([ids[0]!]);
    await expect(cases.bulk('demo', { to: 'approved', items: [...one, ...one], by: 'A' })).rejects.toThrow('A case is listed twice.');
    const many = Array.from({ length: 501 }, (_, i) => ({ id: `TC-DEMO-X-${String(i).padStart(3, '0')}`, expectedHash: 'a'.repeat(64) }));
    await expect(cases.bulk('demo', { to: 'approved', items: many, by: 'A' })).rejects.toThrow('At most 500 cases at a time.');
    expect(await statusOf(ids[0]!)).toBe('draft');
  });
});
