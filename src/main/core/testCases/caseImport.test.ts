import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ApprovalService } from '../approvals/approvalService';
import { hashText, ProjectQueue } from '../approvals/projectQueue';
import { SheetMapping } from '../sheets/sheetMapping';
import { TestCaseStore, type CaseStatus } from './testCaseStore';
import { CaseImport, ImportError, MAX_IMPORT_ROWS, pairSteps, parsePriority, roleOf, splitItems, splitRefs, type ImportRequest } from './caseImport';

let root: string;
let store: FileStore;
let queue: ProjectQueue;
let sheets: SheetMapping;
let cases: TestCaseStore;
let imp: CaseImport;
let t: number;

const APP = 'schemaVersion: 1\nname: Demo\nslug: demo\nplatforms: [web]\nweb:\n  baseUrls: {main: "https://staging.demo.example.com"}\n  allowedDomains: [staging.demo.example.com]\n  loginType: password\n  roles: [viewer, admin]\n  loginCheckUrl: "https://staging.demo.example.com/me"\n  loggedInSelector: "#avatar"\n  exploreRole: viewer\n';
const HEADER = 'ID,Title,Module,Role,Preconditions,Steps,Expected,Priority,Requirement';
const REQ: ImportRequest = { sheetId: 'cases', tab: 'CSV', platforms: ['web'], defaultModule: 'General' };
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csv = (...rows: string[][]) => [HEADER, ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n');
const read = (rel: string) => store.readText(`apps/demo/${rel}`);
const caseOf = async (id: string) => parse(await read(`test-cases/${id}.yaml`)) as Record<string, unknown>;
const caseFiles = async () => (await store.listFiles('apps/demo/test-cases').catch(() => [])).sort();
const tc = (id: string, status: CaseStatus = 'draft', extra: object = {}) =>
  stringify({ schemaVersion: 1, id, title: `Case ${id}`, module: 'Login', platforms: ['web'], steps: [{ action: 'a', expected: 'b' }], priority: 'P2', status, ...extra });

/** Puts a CSV sheet in the project, records it in the manifest and saves the suggested mapping. */
async function sheet(text: string, id = 'cases', saveMapping = true) {
  const rel = `sheets/test-cases/${id}/raw/${id}.csv`;
  await fs.mkdir(path.join(root, 'apps/demo', path.dirname(rel)), { recursive: true });
  await fs.writeFile(path.join(root, 'apps/demo', rel), text);
  const mPath = 'apps/demo/sheets/test-cases/manifest.yaml';
  const m = await store.readData('docManifest', mPath).catch(() => ({ schemaVersion: 1, docType: 'test-case-sheet', entries: [] as never[] }));
  const entry = { id, title: id, date: '2026-12-28', status: 'current', files: [rel], hash: 'a'.repeat(64), uploadedBy: 'QA (QA01)', uploadedAt: '2026-12-28T09:30:00.000Z' };
  await store.writeData('docManifest', mPath, { ...m, entries: [...m.entries.filter((e: { id: string }) => e.id !== id), entry] } as never);
  if (saveMapping) {
    const tab = (await sheets.inspect('demo', 'test-case-sheet', id)).tabs[0]!;
    await sheets.save('demo', 'test-case-sheet', id, tab.name, tab.headerRow, tab.suggested);
  }
}

async function run(req: ImportRequest = REQ, by = 'Asha') {
  const plan = await imp.preview('demo', req);
  return { plan, results: await imp.apply('demo', { ...req, planHash: plan.planHash, by }) };
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-imp-')));
  store = new FileStore(root);
  queue = new ProjectQueue();
  t = 0;
  await store.writeAtomic('apps/demo/app.yaml', APP);
  sheets = new SheetMapping(() => store, queue);
  cases = new TestCaseStore(() => store, queue, new ApprovalService(queue, () => store), () => undefined, { now: () => new Date(Date.UTC(2026, 11, 28, 9, t++)) });
  imp = new CaseImport(() => store, sheets, cases);
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('cell parsing', () => {
  it('splitItems: numbered or bulleted lines start items, other lines continue them; plain lines are items', () => {
    expect(splitItems('1. Open login\n2) Enter user\n   and password\n3 - Submit')).toEqual(['Open login', 'Enter user\nand password', 'Submit']);
    expect(splitItems('Step 1: Open\nStep 2: Close')).toEqual(['Open', 'Close']);
    expect(splitItems('- one\n• two\r\n* three')).toEqual(['one', 'two', 'three']);
    expect(splitItems('Open login\n\n  Submit  ')).toEqual(['Open login', 'Submit']);
    expect(splitItems('Intro line\n1. First')).toEqual(['Intro line', 'First']);
    expect(splitItems('  ')).toEqual([]);
    // A number inside text is not a marker.
    expect(splitItems('Enter 5 items\nPay 10.50')).toEqual(['Enter 5 items', 'Pay 10.50']);
  });

  it('pairSteps: by position when the counts match, else the whole expected text on the last step', () => {
    expect(pairSteps('1. A\n2. B', '1. a\n2. b')).toEqual([{ action: 'A', expected: 'a' }, { action: 'B', expected: 'b' }]);
    expect(pairSteps('1. A\n2. B', 'Done')).toEqual([{ action: 'A', expected: '' }, { action: 'B', expected: 'Done' }]);
    expect(pairSteps('1. A\n2. B', '1. x\n2. y\n3. z')).toEqual([{ action: 'A', expected: '' }, { action: 'B', expected: 'x\ny\nz' }]);
    expect(pairSteps('A', '')).toEqual([{ action: 'A', expected: '' }]);
    expect(pairSteps('', 'x')).toEqual([]);
  });

  it('parsePriority maps common scales; unknown text is null', () => {
    expect(['P1', 'p2', '3', 'Critical', 'High', 'medium', 'Low', 'Trivial', 'P2 - High', 'High priority', 'P0', '5'].map(parsePriority)).toEqual(['P1', 'P2', 'P3', 'P1', 'P2', 'P3', 'P4', 'P4', 'P2', 'P2', 'P1', 'P4']);
    expect(parsePriority('soon')).toBeNull();
    expect(parsePriority('9')).toBeNull();
  });

  it('splitRefs and roleOf', () => {
    expect(splitRefs('REQ-1, REQ-2;REQ-1\nREQ-3 ,')).toEqual(['REQ-1', 'REQ-2', 'REQ-3']);
    expect(roleOf('  Admin User ')).toBe('admin-user');
  });
});

describe('CaseImport (FR-06 US-TD-02 AC1)', () => {
  it('needs a saved mapping with the required fields', async () => {
    await sheet(csv(['', 'Login', '', '', '', '1. Open', '1. Shown', '', '']), 'cases', false);
    await expect(imp.preview('demo', REQ)).rejects.toThrow(/Save the column mapping of "CSV" first/);
    await sheets.save('demo', 'test-case-sheet', 'cases', 'CSV', 0, { title: 'Title', steps: 'Steps' });
    await expect(imp.preview('demo', REQ)).rejects.toThrow(/Map expected/);
    await expect(imp.preview('demo', { ...REQ, tab: 'Other' })).rejects.toThrow(/No tab "Other"/);
    await expect(imp.preview('demo', { ...REQ, sheetId: 'nope' })).rejects.toThrow(ImportError);
  });

  it('creates draft cases with the next ids; module, platforms and priority defaults; history names the row', async () => {
    await sheet(
      csv(
        ['', 'Login works', 'Login', 'Admin', '- user exists\n- logged out', '1. Open login\n2. Submit', '1. Form shown\n2. Home shown', 'High', 'REQ-1, REQ-2'],
        ['', 'Logout works', '', '', '', 'Click logout', 'Login page', '', ''],
      ),
    );
    const { plan, results } = await run();
    expect(plan.counts).toEqual({ create: 2, update: 0, unchanged: 0, error: 0 });
    expect(plan.headerRow).toBe(0);
    expect(results).toEqual([
      { row: 2, id: 'TC-DEMO-LOGIN-001', ok: true, action: 'created' },
      { row: 3, id: 'TC-DEMO-GENERAL-001', ok: true, action: 'created' },
    ]);
    expect(await caseOf('TC-DEMO-LOGIN-001')).toEqual({
      schemaVersion: 1, id: 'TC-DEMO-LOGIN-001', title: 'Login works', module: 'Login', platforms: ['web'],
      steps: [{ action: 'Open login', expected: 'Form shown' }, { action: 'Submit', expected: 'Home shown' }],
      priority: 'P2', role: 'admin', preconditions: ['user exists', 'logged out'], requirementRefs: ['REQ-1', 'REQ-2'], status: 'draft',
      history: [{ at: '2026-12-28T09:00:00.000Z', by: 'Asha', change: 'created as draft (import of sheet cases, tab "CSV", row 2)' }],
    });
    expect(await caseOf('TC-DEMO-GENERAL-001')).toMatchObject({ module: 'General', priority: 'P3', steps: [{ action: 'Click logout', expected: 'Login page' }] });
  });

  it('a row with an app id updates that case (back to draft), never a copy; unchanged rows write nothing', async () => {
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001', 'approved', { role: 'viewer', tags: ['smoke'], needsHuman: true }));
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-002.yaml', tc('TC-DEMO-LOGIN-002'));
    const before2 = await read('test-cases/TC-DEMO-LOGIN-002.yaml');
    await sheet(
      csv(
        ['TC-DEMO-LOGIN-001', 'Login with SSO', '', '', '', '1. a', '1. b', '', ''],
        ['TC-DEMO-LOGIN-002', 'Case TC-DEMO-LOGIN-002', 'Login', '', '', 'a', 'b', 'P2', ''],
      ),
    );
    const { plan, results } = await run();
    expect(plan.rows).toEqual([
      { row: 2, action: 'update', id: 'TC-DEMO-LOGIN-001', title: 'Login with SSO', changes: ['title', 'role'], error: null, warning: 'TC-DEMO-LOGIN-001 is approved; the import returns it to draft.' },
      { row: 3, action: 'unchanged', id: 'TC-DEMO-LOGIN-002', title: 'Case TC-DEMO-LOGIN-002', changes: [], error: null, warning: null },
    ]);
    expect(results.map((r) => r.ok && r.action)).toEqual(['updated', 'unchanged']);
    const c = await caseOf('TC-DEMO-LOGIN-001');
    // Fields the sheet does not map or leaves empty keep their values (module, tags, needsHuman, platforms);
    // a mapped role column that is empty clears the role.
    expect(c).toMatchObject({ title: 'Login with SSO', module: 'Login', status: 'draft', tags: ['smoke'], needsHuman: true, platforms: ['web'] });
    expect(c['role']).toBeUndefined();
    expect((c['history'] as { change: string }[]).at(-1)?.change).toBe('edited title, role; status approved -> draft (import of sheet cases, tab "CSV", row 2)');
    expect(await read('test-cases/TC-DEMO-LOGIN-002.yaml')).toBe(before2);
    expect(await caseFiles()).toEqual(['TC-DEMO-LOGIN-001.yaml', 'TC-DEMO-LOGIN-002.yaml']);
  });

  it("the sheet's own ids are kept as a tag, so a second import updates the same cases (AC1)", async () => {
    await sheet(csv(['L-01', 'Login works', 'Login', '', '', 'Open', 'Shown', '', ''], ['L-02', 'Logout', 'Login', '', '', 'Click', 'Gone', '', '']));
    await run();
    expect(await caseOf('TC-DEMO-LOGIN-001')).toMatchObject({ tags: ['sheet-id:L-01'] });
    await sheet(csv(['L-02', 'Logout works', 'Login', '', '', 'Click', 'Gone', '', ''], ['L-01', 'Login works', 'Login', '', '', 'Open', 'Shown', '', ''], ['L-03', 'New', 'Login', '', '', 'x', 'y', '', '']), 'cases2');
    const { plan } = await run({ ...REQ, sheetId: 'cases2' });
    expect(plan.rows.map((r) => [r.action, r.id])).toEqual([
      ['update', 'TC-DEMO-LOGIN-002'],
      ['unchanged', 'TC-DEMO-LOGIN-001'],
      ['create', null],
    ]);
    expect(await caseFiles()).toEqual(['TC-DEMO-LOGIN-001.yaml', 'TC-DEMO-LOGIN-002.yaml', 'TC-DEMO-LOGIN-003.yaml']);
    expect(await caseOf('TC-DEMO-LOGIN-002')).toMatchObject({ title: 'Logout works', tags: ['sheet-id:L-02'] });
  });

  it('rows are numbered as in Excel when a title line is above the header', async () => {
    await sheet(`Login cases export\r\n${csv(['', 'A', 'Login', '', '', 'a', 'b', '', ''])}`);
    const { plan, results } = await run();
    expect(plan.headerRow).toBe(1);
    expect(plan.rows.map((r) => r.row)).toEqual([3]);
    expect(results).toEqual([{ row: 3, id: 'TC-DEMO-LOGIN-001', ok: true, action: 'created' }]);
  });

  it('a row without id and title continues the case above (one step per row)', async () => {
    await sheet(csv(['', 'Checkout', 'Cart', '', '', 'Add item', 'In cart', '', ''], ['', '', '', '', '', 'Pay', 'Paid', '', ''], ['', '', '', '', '', '', 'Mail sent', '', ''], ['', 'Next', 'Cart', '', '', 'x', 'y', '', '']));
    const { plan } = await run();
    expect(plan.rows.map((r) => [r.row, r.action])).toEqual([
      [2, 'create'],
      [5, 'create'],
    ]);
    expect((await caseOf('TC-DEMO-CART-001'))['steps']).toEqual([{ action: 'Add item', expected: 'In cart' }, { action: 'Pay', expected: 'Paid' }]);
  });

  it('rows that cannot be used are reported and skipped; the others are imported', async () => {
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-009.yaml', tc('TC-DEMO-LOGIN-009', 'retired'));
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-010.yaml', 'schemaVersion: 1\nid: [');
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-011.yaml', tc('TC-DEMO-LOGIN-011'));
    await sheet(
      csv(
        ['', '', '', '', '', '', 'x', '', ''],
        ['', 'No steps', '', '', '', '', 'x', '', ''],
        ['', 'Bad prio', '', '', '', 'a', 'b', 'Soon', ''],
        ['', 'Bad role', '', 'Guest', '', 'a', 'b', '', ''],
        ['', 'Odd role', '', 'Ädmin!', '', 'a', 'b', '', ''],
        ['TC-DEMO-LOGIN-777', 'Unknown id', '', '', '', 'a', 'b', '', ''],
        ['TC-DEMO-LOGIN-009', 'Retired', '', '', '', 'a', 'b', '', ''],
        ['TC-DEMO-LOGIN-010', 'Damaged', '', '', '', 'a', 'b', '', ''],
        ['', 'T'.repeat(301), '', '', '', 'a', 'b', '', ''],
        ['X1', 'First', '', '', '', 'a', 'b', '', ''],
        ['X1', 'Second', '', '', '', 'a', 'b', '', ''],
        ['', 'Good', 'Login', '', '', 'a', 'b', '', ''],
        ['TC-DEMO-LOGIN-011', 'Guest update', '', 'Guest', '', 'a', 'b', '', ''],
      ),
    );
    const { plan, results } = await run();
    expect(plan.rows.map((r) => [r.row, r.action, r.error])).toEqual([
      [2, 'error', 'No title.'],
      [3, 'error', 'No steps.'],
      [4, 'error', 'Unknown priority "Soon" (use P1–P4, Critical, High, Medium or Low).'],
      [5, 'error', '"guest" is not a role of this project (viewer, admin).'],
      [6, 'error', '"Ädmin!" is not a usable role name (letters, digits, - and _).'],
      [7, 'error', 'No test case TC-DEMO-LOGIN-777 in this project (ids are never reused; clear the id to create a new case).'],
      [8, 'error', 'TC-DEMO-LOGIN-009 is retired. Restore it as a draft first.'],
      [9, 'error', 'TC-DEMO-LOGIN-010 cannot be read; fix it on the Test Design tab first.'],
      [10, 'error', expect.stringContaining('/title')],
      [11, 'create', null],
      [12, 'error', 'Row 11 is the same case.'],
      [13, 'create', null],
      [14, 'error', '"guest" is not a role of this project (viewer, admin).'],
    ]);
    expect(plan.counts).toEqual({ create: 2, update: 0, unchanged: 0, error: 11 });
    expect(results.map((r) => r.row)).toEqual([11, 13]);
  });

  it('a row without id updates the one case with its module and title, so a second import adds nothing', async () => {
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001', 'approved'));
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-PAY-001.yaml', tc('TC-DEMO-PAY-001', 'draft', { module: 'Pay', title: 'Twice' }));
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-PAY-002.yaml', tc('TC-DEMO-PAY-002', 'draft', { module: 'Pay', title: 'Twice' }));
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-PAY-003.yaml', tc('TC-DEMO-PAY-003', 'retired', { module: 'Pay', title: 'Gone' }));
    await sheet(
      csv(
        ['', ' case tc-demo-login-001 ', 'login', '', '', 'a', 'c', '', ''],
        ['', 'Twice', 'Pay', '', '', 'a', 'b', '', ''],
        ['', 'Gone', 'Pay', '', '', 'a', 'b', '', ''],
        ['', 'Fresh', 'Pay', '', '', 'a', 'b', '', ''],
        ['', 'fresh', 'pay', '', '', 'a', 'b', '', ''],
        ['7', 'Numbered', 'Login', '', '', 'a', 'b', '', ''],
      ),
    );
    const { plan } = await run();
    expect(plan.rows.map((r) => [r.action, r.id, r.error, r.warning])).toEqual([
      ['update', 'TC-DEMO-LOGIN-001', null, 'Matched by module and title (the row has no id). TC-DEMO-LOGIN-001 is approved; the import returns it to draft.'],
      ['create', null, null, '2 cases have this module and title (TC-DEMO-PAY-001, TC-DEMO-PAY-002); a new case is created.'],
      ['create', null, null, null],
      ['create', null, null, null],
      ['error', null, 'Row 5 is the same case.', null],
      ['create', null, null, '"7" is a plain number; it matches any earlier import with that number.'],
    ]);
    // Matching ignores case and outer spaces; the sheet's spelling is then written to the case.
    expect(plan.rows[0]?.changes).toEqual(['title', 'module', 'steps']);
    const again = await imp.preview('demo', REQ);
    expect(again.rows.map((r) => r.action)).toEqual(['unchanged', 'create', 'unchanged', 'unchanged', 'error', 'unchanged']);
  });

  it('apply refuses when the plan changed since the preview, and writes nothing', async () => {
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001'));
    await sheet(csv(['TC-DEMO-LOGIN-001', 'Renamed', '', '', '', 'a', 'b', '', ''], ['', 'New', 'Login', '', '', 'a', 'b', '', '']));
    const plan = await imp.preview('demo', REQ);
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001', 'draft', { tags: ['x'] }));
    const after = await read('test-cases/TC-DEMO-LOGIN-001.yaml');
    await expect(imp.apply('demo', { ...REQ, planHash: plan.planHash, by: 'Asha' })).rejects.toThrow(/changed since the preview/);
    await expect(imp.apply('demo', { ...REQ, planHash: '0'.repeat(64), by: 'Asha' })).rejects.toThrow(/changed since the preview/);
    expect(await read('test-cases/TC-DEMO-LOGIN-001.yaml')).toBe(after);
    expect(await caseFiles()).toEqual(['TC-DEMO-LOGIN-001.yaml']);
    // A new preview of the same sheet is accepted.
    const again = await imp.preview('demo', REQ);
    expect(await imp.apply('demo', { ...REQ, planHash: again.planHash, by: 'Asha' })).toHaveLength(2);
    expect(hashText(await read('test-cases/TC-DEMO-LOGIN-001.yaml'))).not.toBe(hashText(after));
  });

  it('an update whose case changed after the plan was checked is reported, not written', async () => {
    await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001'));
    await sheet(csv(['', 'New', 'Login', '', '', 'a', 'b', '', ''], ['TC-DEMO-LOGIN-001', 'Renamed', '', '', '', 'a', 'b', '', '']));
    const plan = await imp.preview('demo', REQ);
    // The case changes after apply's own re-check, while the row above is written.
    const racing = new CaseImport(() => store, sheets, {
      create: async (...a) => {
        await store.writeAtomic('apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001', 'draft', { tags: ['y'] }));
        return cases.create(...a);
      },
      projectProblems: cases.projectProblems.bind(cases),
      update: cases.update.bind(cases),
    });
    expect(await racing.apply('demo', { ...REQ, planHash: plan.planHash, by: 'Asha' })).toEqual([
      { row: 2, id: 'TC-DEMO-LOGIN-002', ok: true, action: 'created' },
      { row: 3, id: 'TC-DEMO-LOGIN-001', ok: false, conflict: true, error: 'changed since the preview' },
    ]);
    expect(await caseOf('TC-DEMO-LOGIN-001')).toMatchObject({ title: 'Case TC-DEMO-LOGIN-001', tags: ['y'] });
  });

  it('refuses: no QA name, no default module, platforms outside the project, too many rows', async () => {
    await sheet(csv(['', 'A', '', '', '', 'a', 'b', '', '']));
    const plan = await imp.preview('demo', REQ);
    await expect(imp.apply('demo', { ...REQ, planHash: plan.planHash, by: ' ' })).rejects.toThrow(/QA identity/);
    await expect(imp.preview('demo', { ...REQ, defaultModule: '  ' })).rejects.toThrow(/module for rows without one/);
    await expect(imp.preview('demo', { ...REQ, platforms: ['android'] })).rejects.toThrow(/does not test on android/);
    expect(await caseFiles()).toEqual([]);
    const many = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => ['', `Case ${i}`, '', '', '', 'a', 'b', '', '']);
    await sheet(csv(...many), 'big');
    await expect(imp.preview('demo', { ...REQ, sheetId: 'big' })).rejects.toThrow(/more than 2000 rows/);
    // Empty rows at the end do not count.
    await sheet(`${csv(...many.slice(1))}\r\n${',,,,,,,,\r\n'.repeat(15)}`, 'fits');
    expect((await imp.preview('demo', { ...REQ, sheetId: 'fits' })).counts.create).toBe(MAX_IMPORT_ROWS);
  });
});
