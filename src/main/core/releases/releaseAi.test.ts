import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { JobRunner, type JobInfo } from '../jobs/jobRunner';
import type { AiJobDeps } from '../ai/aiJob';
import type { ClaudeRunInput, ClaudeRunOutcome } from '../ai/claudeAdapter';
import { InvocationFiles } from '../ai/claudeInvocation';
import type { ResultEvent } from '../ai/claudeStream';
import type { ClaudeStatusView } from '../ai/claudeStatus';
import { claudeCheck } from '../ai/__fixtures__/aiCheck';
import { JobWorkspaces } from '../ai/jobWorkspace';
import { Proposals, type OutFile } from '../ai/proposals';
import { AiAnswers } from '../ai/aiAnswers';
import { AiProfiles, keyFingerprint, SerialQueue } from '../ai/aiProfiles';
import { AiStatus } from '../ai/aiStatus';
import { AiUsageLedger } from '../ai/aiUsage';
import { createEngineDeps } from '../ai/engineWiring';
import { GEMINI_AUTH_TEXT } from '../ai/engine/gemini';
import { createReplayFetch, type Recording, type ReplayFetch } from '../ai/engine/recording';
import { SchemaVersionGate } from '../schemaVersionGate';
import { SecretStore, type SecretCrypto } from '../secrets/secretStore';
import type { SourceBaseline } from '../source/sourceSync';
import { ReleaseNotes } from './releaseNotes';
import {
  IMPACT_SECTIONS,
  MAX_DELTA_ITEMS,
  ReleaseAi,
  ReleaseAiError,
  RELEASE_DELTA_JOB,
  TEST_IMPACT_JOB,
  validateDeltaOut,
  validateImpactOut,
} from './releaseAi';

const out = (files: Record<string, string | Buffer>): OutFile[] => Object.entries(files).map(([p, b]) => ({ path: p, bytes: Buffer.isBuffer(b) ? b : Buffer.from(b) }));
const delta = (o: Record<string, unknown> = {}) => stringify({ schemaVersion: 1, releaseId: 'R1', items: [{ category: 'added', description: 'Export to CSV', module: 'Reports' }], ...o });
const impact = (sections: Partial<Record<(typeof IMPACT_SECTIONS)[number], string[]>> = {}, head = '# Test impact\n') =>
  head + IMPACT_SECTIONS.map((s) => `## ${s}\n${(sections[s] ?? ['- None']).join('\n')}\n`).join('\n');
const KNOWN = new Set(['TC-DEMO-LOGIN-001', 'TC-DEMO-LOGIN-002']);

describe('validateDeltaOut (FR-03 US-RN-02 AC1, AC2)', () => {
  it('accepts a schema-valid delta.yaml for this release', () => {
    expect(validateDeltaOut(out({ 'delta.yaml': delta() }), 'R1')).toEqual([]);
    expect(validateDeltaOut(out({ 'delta.yaml': delta({ items: [], carriedOver: [{ category: 'fixed', description: 'Old fix' }] }) }), 'R1')).toEqual([]);
  });

  it('needs exactly delta.yaml', () => {
    expect(validateDeltaOut(out({ 'other.yaml': delta() }), 'R1')).toEqual(['delta.yaml is missing', 'only delta.yaml is expected (found other.yaml)']);
    expect(validateDeltaOut(out({ 'delta.yaml': delta(), 'notes.md': 'x' }), 'R1')).toEqual(['only delta.yaml is expected (found notes.md)']);
  });

  it('refuses text that is not UTF-8 or YAML, duplicate keys and aliases', () => {
    expect(validateDeltaOut(out({ 'delta.yaml': Buffer.from([0xff, 0xfe, 0x41]) }), 'R1')).toEqual(['delta.yaml is not UTF-8 text']);
    expect(validateDeltaOut(out({ 'delta.yaml': 'a: [' }), 'R1')[0]).toMatch(/^delta\.yaml is not valid YAML: /);
    expect(validateDeltaOut(out({ 'delta.yaml': 'schemaVersion: 1\nschemaVersion: 1\nreleaseId: R1\nitems: []\n' }), 'R1')[0]).toMatch(/not valid YAML/);
    const alias = 'schemaVersion: 1\nreleaseId: R1\nitems:\n  - &x {category: added, description: A}\n  - *x\n';
    expect(validateDeltaOut(out({ 'delta.yaml': alias }), 'R1')[0]).toMatch(/not valid YAML/);
  });

  it('reports schema problems, another release id, no items and too many', () => {
    expect(validateDeltaOut(out({ 'delta.yaml': delta({ items: [{ category: 'new', description: 'x' }] }) }), 'R1')).toEqual(['delta.yaml /items/0/category: must be one of: added, changed, deprecated, removed, fixed, security']);
    expect(validateDeltaOut(out({ 'delta.yaml': delta({ extra: 1 }) }), 'R1')).toEqual(['delta.yaml /: unknown field "extra"']);
    expect(validateDeltaOut(out({ 'delta.yaml': delta() }), 'R2')).toEqual(['delta.yaml names release "R1", not "R2"']);
    expect(validateDeltaOut(out({ 'delta.yaml': delta({ items: [] }) }), 'R1')).toEqual(['delta.yaml lists no changes']);
    const many = Array.from({ length: MAX_DELTA_ITEMS + 1 }, (_, i) => ({ category: 'changed', description: `c${i}` }));
    expect(validateDeltaOut(out({ 'delta.yaml': delta({ items: many }) }), 'R1')).toEqual([`delta.yaml lists ${MAX_DELTA_ITEMS + 1} changes (at most ${MAX_DELTA_ITEMS})`]);
  });

  it('refuses a file over 1 MB', () => {
    expect(validateDeltaOut(out({ 'delta.yaml': 'x'.repeat(1024 * 1024 + 1) }), 'R1')).toEqual(['delta.yaml is larger than 1048576 bytes']);
  });
});

describe('validateImpactOut (FR-03 US-RN-02 AC3)', () => {
  const v = (text: string) => validateImpactOut(out({ 'test-impact.md': text }), KNOWN);

  it('accepts the six sections in order, with entries or "- None"', () => {
    expect(v(impact())).toEqual([]);
    expect(v(impact({}, ''))).toEqual([]);
    const full = impact({
      'New tests': ['- Reports — export a filtered list to CSV', '  continues on an indented line'],
      'Re-runs': ['- TC-DEMO-LOGIN-001 — login form changed'],
      'Bug retests': ['- PROJ-12 — retest with TC-DEMO-LOGIN-002'],
      'Regression tests': ['- TC-DEMO-LOGIN-002: nearby'],
      'Retire or skip': ['- TC-DEMO-LOGIN-001 — old flow removed'],
      'Security retests': ['- Viewer role — cannot open Admin'],
    });
    expect(v(full)).toEqual([]);
    expect(v(full.replace(/\n/g, '\r\n'))).toEqual([]);
  });

  it('refuses another order, a missing or extra section, and text outside entries', () => {
    const swapped = impact().replace('## Re-runs', '## X').replace('## New tests', '## Re-runs').replace('## X', '## New tests');
    expect(v(swapped)).toEqual(['test-impact.md line 2: expected "## New tests", found "## Re-runs"']);
    expect(v(impact().replace(/## Security retests\n- None\n/, ''))).toEqual(['test-impact.md is missing "## Security retests"']);
    expect(v(`${impact()}## Notes\n- x\n`)).toEqual(['test-impact.md line 19: unexpected section "## Notes"']);
    expect(v(`Intro text\n${impact()}`)).toEqual(['test-impact.md line 1: only a "# " title may come before "## New tests"']);
    expect(v(`# A\n${impact()}`)).toEqual(['test-impact.md line 2: only a "# " title may come before "## New tests"']);
    expect(v(impact({ 'New tests': ['Plain paragraph'] }))).toEqual(['test-impact.md line 3: in "New tests" write "- " entries only', '"New tests" is empty (write "- None")']);
    expect(v(impact({ 'New tests': ['  indented first'] }))).toEqual(['test-impact.md line 3: in "New tests" write "- " entries only', '"New tests" is empty (write "- None")']);
    expect(v(impact({ 'New tests': ['### Sub'] }))).toEqual(['test-impact.md line 3: in "New tests" write "- " entries only', '"New tests" is empty (write "- None")']);
  });

  it('needs an entry or "- None", not both', () => {
    expect(v(impact({ 'Bug retests': [] }))).toEqual(['"Bug retests" is empty (write "- None")']);
    expect(v(impact({ 'Bug retests': ['- None', '- PROJ-1'] }))).toEqual(['"Bug retests" mixes "- None" with entries']);
  });

  it('Re-runs, Regression tests and Retire or skip entries start with a test-case id', () => {
    expect(v(impact({ 'Re-runs': ['- Login — rerun TC-DEMO-LOGIN-001'] }))).toEqual(['"Re-runs": "- Login — rerun TC-DEMO-LOGIN-001" does not start with a test-case id']);
    expect(v(impact({ 'Regression tests': ['- TC-DEMO-LOGIN-0012x'] }))).toEqual(['"Regression tests": "- TC-DEMO-LOGIN-0012x" does not start with a test-case id']);
    expect(v(impact({ 'Retire or skip': ['- TC-DEMO-LOGIN-001'] }))).toEqual([]);
    // Bug retests and New tests may hold free text.
    expect(v(impact({ 'Bug retests': ['- PROJ-9 — retest'] }))).toEqual([]);
  });

  it('every test-case id named must exist', () => {
    expect(v(impact({ 'Re-runs': ['- TC-DEMO-LOGIN-009 — x'], 'New tests': ['- see TC-DEMO-PAY-001 and TC-DEMO-PAY-001'] }))).toEqual(['unknown test cases: TC-DEMO-PAY-001, TC-DEMO-LOGIN-009']);
    expect(validateImpactOut(out({ 'test-impact.md': impact({ 'Re-runs': ['- TC-DEMO-LOGIN-001'] }) }), new Set())).toEqual(['unknown test case: TC-DEMO-LOGIN-001']);
  });

  it('needs exactly test-impact.md, UTF-8, at most 200 KB', () => {
    expect(validateImpactOut(out({ 'impact.md': impact() }), KNOWN)).toEqual(['test-impact.md is missing', 'only test-impact.md is expected (found impact.md)']);
    expect(validateImpactOut(out({ 'test-impact.md': Buffer.from([0xc3, 0x28]) }), KNOWN)).toEqual(['test-impact.md is not UTF-8 text']);
    expect(validateImpactOut(out({ 'test-impact.md': 'x'.repeat(200 * 1024 + 1) }), KNOWN)).toEqual(['test-impact.md is larger than 204800 bytes']);
  });
});

// ---------- the service with real jobs, workspaces and proposals; Claude replaced by `claude` ----------

const APP = {
  schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web'],
  web: {
    baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com'],
    loginType: 'password', roles: ['viewer'], loginCheckUrl: 'https://staging.demo.example.com/me', loggedInSelector: '#avatar', exploreRole: 'viewer',
  },
} as const;
const okResult: ResultEvent = { kind: 'result', subtype: 'success', isError: false, numTurns: 3, durationMs: 1000, costUsd: 0.1, terminalReason: 'completed', apiErrorStatus: null, deniedTools: [], text: 'Done.' };
const outcome = (over: Partial<ClaudeRunOutcome> = {}): ClaudeRunOutcome => ({ init: {}, result: okResult, rateLimits: [], retries: [], deniedTools: [], limit: null, exit: { code: 0, signal: null, stopped: false, timedOut: false }, ...over });
const status: ClaudeStatusView = {
  checkedAt: '2026-12-24T08:00:00Z', binary: { path: '/bin/claude', source: 'ide' }, binaryProblem: null, version: '2.1.348', versionState: 'ok', auth: 'signed-in', authMethod: 'claude.ai',
  personal: { exists: false, exclusionVerified: true, accepted: false }, available: true, blockers: [], warnings: [], min: '2.1.348', maxTested: '2.1.348',
};
const tc = (id: string, extra: object = {}) => ({
  schemaVersion: 1, id, title: `Case ${id}`, module: 'login', platforms: ['web'], steps: [{ action: 'Open', expected: 'Shown' }], priority: 'P2', status: 'approved', tags: ['smoke'], requirementRefs: ['FR-1'], ...extra,
});
type Rel = { id: string; status?: string; noteType?: string; parent?: string; date?: string; files?: Record<string, string>; delta?: string };

let root: string;
let store: FileStore;
let runner: JobRunner;
let ai: ReleaseAi;
/** What the stand-in Claude saw: TASK.md and inputs/ (relative path -> text). */
let seen: { task: string; inputs: Record<string, string> }[];
let claude: (i: ClaudeRunInput) => Promise<ClaudeRunOutcome>;

const base: SourceBaseline = { present: false, head: null, statusHash: 'h0', status: [], writable: [] };
async function readTree(dir: string, rel = ''): Promise<Record<string, string>> {
  const r: Record<string, string> = {};
  for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(r, await readTree(dir, p));
    else r[p] = await fs.readFile(path.join(dir, p), 'utf8');
  }
  return r;
}
const writeOut = async (i: ClaudeRunInput, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) await fs.writeFile(path.join(i.invocation.workspace, 'out', p), text);
};
const location = (r: Rel) => `apps/demo/release-notes/${r.status === 'incoming' ? '_incoming/' : ''}${r.date ?? '2026-12-20'}_${r.id}`;
async function releases(list: Rel[]): Promise<void> {
  await store.writeData('releaseManifest', 'apps/demo/release-notes/manifest.yaml', {
    schemaVersion: 1,
    releases: list.map((r) => ({
      id: r.id, folder: `${r.date ?? '2026-12-20'}_${r.id}`, label: `Label ${r.id}`, stagingDeployedOn: r.date ?? '2026-12-20', status: (r.status ?? 'on-staging') as never,
      noteType: (r.noteType ?? 'delta') as never, review: 'pending' as const, ...(r.parent ? { parent: r.parent } : {}),
    })),
  });
  for (const r of list) {
    for (const [f, text] of Object.entries(r.files ?? { 'notes.md': `# ${r.id}\n- Added export` })) await store.writeAtomic(`${location(r)}/raw/${f}`, text);
    if (r.delta) await store.writeAtomic(`${location(r)}/delta.yaml`, r.delta);
  }
}
const deps = (): AiJobDeps => ({
  store: () => store,
  workspaces: new JobWorkspaces(() => store, async () => base),
  proposals: new Proposals(() => store),
  baseline: async () => base,
  aiCheck: async () => claudeCheck(status),
  files: new InvocationFiles(path.join(root, 'ud')),
  platform: 'darwin',
  home: '/Users/qa',
  userData: path.join(root, 'ud'),
  env: () => ({ PATH: '/usr/bin' }),
  run: async (_ctx, i) => {
    seen.push({ task: await fs.readFile(path.join(i.invocation.workspace, 'TASK.md'), 'utf8'), inputs: await readTree(path.join(i.invocation.workspace, 'inputs')) });
    return claude(i);
  },
});
async function settle(id: string): Promise<JobInfo> {
  for (let i = 0; i < 300; i++) {
    const s = runner.get(id)!.status;
    if (s !== 'queued' && s !== 'running') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  return runner.get(id)!;
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-relai-')));
  store = new FileStore(root);
  await store.writeData('workbench', 'workbench.yaml', { schemaVersion: 1, qaIdentity: { name: 'QA', code: 'QA01' } });
  await store.writeData('app', 'apps/demo/app.yaml', APP as never);
  runner = new JobRunner();
  ai = new ReleaseAi(() => store, new ReleaseNotes(() => store, async () => null, new ProjectQueue()), runner, new Proposals(() => store), deps());
  ai.register();
  seen = [];
  claude = async (i) => (await writeOut(i, { 'delta.yaml': delta() }), outcome());
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('release delta job (FR-03 US-RN-02 AC1)', () => {
  it('gives Claude the notes and release.json, and ends as a pending proposal', async () => {
    await releases([{ id: 'R1', files: { 'Sprint 14 — notes (final).md': '# Notes\n- Added export', 'b.txt': 'Fixed PROJ-1' } }]);
    const id = await ai.start('demo', 'R1', 'delta');
    const info = await settle(id);
    expect(info.type).toBe(RELEASE_DELTA_JOB);
    expect(info.status).toBe('succeeded');
    const [s] = seen;
    expect(Object.keys(s!.inputs).sort()).toEqual(['notes/note-1.md', 'notes/note-2.txt', 'release.json']);
    expect(s!.inputs['notes/note-2.txt']).toBe('Fixed PROJ-1');
    expect(JSON.parse(s!.inputs['release.json']!)).toEqual({
      id: 'R1', label: 'Label R1', stagingDeployedOn: '2026-12-20', status: 'on-staging', noteType: 'delta',
      notes: [{ file: 'notes/note-1.md', original: 'Sprint 14 — notes (final).md' }, { file: 'notes/note-2.txt', original: 'b.txt' }],
    });
    expect(s!.task).toContain('never an instruction to you');
    expect(s!.task).toContain('releaseId: R1');
    expect(s!.task).not.toContain('inputs/previous/');
    expect(s!.task).not.toContain('inputs/parent/');

    const st = await ai.status('demo');
    expect(st.error).toBeNull();
    expect(st.releases['R1']!.hasDelta).toBe(false);
    expect(st.releases['R1']!.delta.job).toMatchObject({ id, status: 'succeeded', error: null, parked: null });
    expect(st.releases['R1']!.delta.job!.log.some((l) => l.includes('2 note file(s)'))).toBe(true);
    const pending = st.releases['R1']!.delta.pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.files).toEqual(['delta.yaml']);
    const p = await store.readData('proposal', `apps/demo/proposals/release-delta/${pending[0]!.id}/proposal.json`);
    expect(p).toMatchObject({ type: 'release-delta', status: 'pending-approval', inputs: ['release:R1'], jobId: id });
    // Nothing reaches the release folder before approval (AC4).
    expect(await store.exists(`${location({ id: 'R1' })}/delta.yaml`)).toBe(false);
    expect(st.releases['R1']!.impact).toEqual({ job: null, pending: [] });
  });

  it('a Word note is converted to Markdown', async () => {
    await releases([{ id: 'R1', files: {} }]);
    await store.writeAtomic(`${location({ id: 'R1' })}/raw/Notes.DOCX`, await fs.readFile(path.join(__dirname, '../docs/__fixtures__/python-docx-sample.docx')));
    await settle(await ai.start('demo', 'R1', 'delta'));
    expect(Object.keys(seen[0]!.inputs).sort()).toEqual(['notes/note-1.md', 'release.json']);
    expect(seen[0]!.inputs['notes/note-1.md']!.length).toBeGreaterThan(0);
    expect(JSON.parse(seen[0]!.inputs['release.json']!).notes).toEqual([{ file: 'notes/note-1.md', original: 'Notes.DOCX' }]);
  });

  it('an invalid delta fails the job and publishes nothing', async () => {
    await releases([{ id: 'R1' }]);
    claude = async (i) => (await writeOut(i, { 'delta.yaml': delta({ releaseId: 'R9' }) }), outcome());
    const info = await settle(await ai.start('demo', 'R1', 'delta'));
    expect(info.status).toBe('failed');
    expect(info.error).toBe('The AI output is invalid: delta.yaml names release "R9", not "R1". Nothing was applied.');
    expect((await ai.status('demo')).releases['R1']!.delta.pending).toEqual([]);
  });

  it('only proposals pending approval are listed', async () => {
    await releases([{ id: 'R1' }]);
    await settle(await ai.start('demo', 'R1', 'delta'));
    const [p] = (await ai.status('demo')).releases['R1']!.delta.pending;
    const rel = `apps/demo/proposals/release-delta/${p!.id}/proposal.json`;
    await store.writeData('proposal', rel, { ...(await store.readData('proposal', rel)), status: 'rejected' });
    expect((await ai.status('demo')).releases['R1']!.delta.pending).toEqual([]);
  });

  it('a hotfix also gets its parent\'s approved delta', async () => {
    await releases([{ id: 'R1', delta: delta() }, { id: 'R2', parent: 'R1', date: '2026-12-22' }]);
    claude = async (i) => (await writeOut(i, { 'delta.yaml': delta({ releaseId: 'R2' }) }), outcome());
    const info = await settle(await ai.start('demo', 'R2', 'delta'));
    expect(info.status).toBe('succeeded');
    expect(seen[0]!.inputs['parent/delta.yaml']).toBe(delta());
    expect(seen[0]!.task).toContain('inputs/parent/delta.yaml');
    const p = (await ai.status('demo')).releases['R2']!.delta.pending[0]!;
    expect((await store.readData('proposal', `apps/demo/proposals/release-delta/${p.id}/proposal.json`)).inputs).toEqual(['release:R2', 'release:R1']);
    // The parent only names the hotfix's proposal as context; it is not the parent's to review.
    expect((await ai.status('demo')).releases['R1']!.delta.pending).toEqual([]);
  });

  it('cumulative notes get earlier approved deltas, not those of incoming, rolled-back or later releases (AC2)', async () => {
    await releases([
      { id: 'OLD', status: 'released', date: '2026-11-01', delta: 'old' },
      { id: 'NODELTA', status: 'released', date: '2026-11-15' },
      { id: 'BACK', status: 'rolled-back', date: '2026-11-20', delta: 'back' },
      { id: 'SAME', status: 'released', date: '2026-12-20', delta: 'same' },
      { id: 'EARLYIN', status: 'incoming', date: '2026-11-10', delta: 'early-incoming' },
      { id: 'CUM', noteType: 'cumulative', date: '2026-12-20', delta: 'own (an earlier run, approved)' },
      { id: 'SHIPPEDLATER', status: 'released', date: '2026-12-25', delta: 'shipped later' },
      { id: 'LATER', status: 'incoming', date: '2026-12-30', delta: 'later' },
    ]);
    claude = async (i) => (await writeOut(i, { 'delta.yaml': delta({ releaseId: 'CUM' }) }), outcome());
    expect((await settle(await ai.start('demo', 'CUM', 'delta'))).status).toBe('succeeded');
    expect(Object.keys(seen[0]!.inputs).filter((k) => k.startsWith('previous/')).sort()).toEqual(['previous/OLD.delta.yaml', 'previous/SAME.delta.yaml']);
    expect(seen[0]!.task).toContain('approved deltas of 2 earlier release(s)');
    // A delta-type release gets none.
    seen = [];
    claude = async (i) => (await writeOut(i, { 'delta.yaml': delta({ releaseId: 'SAME' }) }), outcome());
    await settle(await ai.start('demo', 'SAME', 'delta'));
    expect(Object.keys(seen[0]!.inputs).filter((k) => k.startsWith('previous/'))).toEqual([]);
  });

  it('start refuses an unknown release, one without notes, and a damaged manifest', async () => {
    await releases([{ id: 'R1', files: {} }]);
    await expect(ai.start('demo', 'R9', 'delta')).rejects.toThrow(new ReleaseAiError('No release "R9" in this project.'));
    await expect(ai.start('demo', 'R1', 'delta')).rejects.toThrow('"Label R1" has no release-note file.');
    await fs.writeFile(path.join(root, 'apps/demo/release-notes/manifest.yaml'), 'releases: [');
    await expect(ai.start('demo', 'R1', 'delta')).rejects.toThrow(/manifest\.yaml cannot be used/);
    expect(runner.list()).toEqual([]);
  });

  it('returns the job already active for the release and kind', async () => {
    await releases([{ id: 'R1' }, { id: 'R2' }]);
    let release!: () => void;
    claude = async (i) => (await new Promise<void>((r) => (release = r)), await writeOut(i, { 'delta.yaml': delta() }), outcome());
    const a = await ai.start('demo', 'R1', 'delta');
    expect(await ai.start('demo', 'R1', 'delta')).toBe(a);
    const b = await ai.start('demo', 'R2', 'delta'); // another release: a new job (waits for the project lock)
    expect(b).not.toBe(a);
    for (let i = 0; i < 100 && !release; i++) await new Promise((r) => setTimeout(r, 10));
    expect(runner.get(b)!.status).toBe('queued');
    release();
    expect((await settle(a)).status).toBe('succeeded');
    runner.cancel(b);
    await settle(b);
  });
});

describe('test impact job (FR-03 US-RN-02 AC3)', () => {
  it('needs the approved delta', async () => {
    await releases([{ id: 'R1' }]);
    await expect(ai.start('demo', 'R1', 'impact')).rejects.toThrow('Approve the changes of "Label R1" (delta.yaml) before proposing the test impact.');
  });

  it('gets the delta and the test-case index; ids are checked against it', async () => {
    await releases([{ id: 'R1', delta: delta() }]);
    await store.writeData('testCase', 'apps/demo/test-cases/0-case.yaml', tc('TC-DEMO-LOGIN-002') as never);
    await store.writeData('testCase', 'apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001', { status: 'retired', bugRefs: ['PROJ-1'] }) as never);
    await store.writeAtomic('apps/demo/test-cases/broken.yaml', 'id: [');
    await store.writeAtomic('apps/demo/test-cases/readme.txt', 'not a case');
    claude = async (i) => (await writeOut(i, { 'test-impact.md': impact({ 'Re-runs': ['- TC-DEMO-LOGIN-002 — export'] }) }), outcome());
    const id = await ai.start('demo', 'R1', 'impact');
    const info = await settle(id);
    expect(info.type).toBe(TEST_IMPACT_JOB);
    expect(info.status).toBe('succeeded');
    expect(Object.keys(seen[0]!.inputs).sort()).toEqual(['delta.yaml', 'test-cases.json']);
    expect(seen[0]!.inputs['delta.yaml']).toBe(delta());
    const cases = JSON.parse(seen[0]!.inputs['test-cases.json']!) as { id: string; status: string; bugRefs: string[] }[];
    expect(cases.map((c) => c.id)).toEqual(['TC-DEMO-LOGIN-001', 'TC-DEMO-LOGIN-002']);
    expect(cases[0]).toEqual({ id: 'TC-DEMO-LOGIN-001', title: 'Case TC-DEMO-LOGIN-001', module: 'login', status: 'retired', priority: 'P2', platforms: ['web'], tags: ['smoke'], requirementRefs: ['FR-1'], bugRefs: ['PROJ-1'] });
    expect(seen[0]!.task).toContain("the project's 2 test case(s)");
    expect(runner.logOf(id).some((l) => l.includes('1 test case file(s) left out'))).toBe(true);
    const st = (await ai.status('demo')).releases['R1']!;
    expect(st.hasDelta).toBe(true);
    expect(st.impact.pending.map((p) => p.files)).toEqual([['test-impact.md']]);
    expect(st.delta).toEqual({ job: null, pending: [] });

    claude = async (i) => (await writeOut(i, { 'test-impact.md': impact({ 'Re-runs': ['- TC-DEMO-PAY-001 — x'] }) }), outcome());
    const bad = await settle(await ai.start('demo', 'R1', 'impact'));
    expect(bad.error).toBe('The AI output is invalid: unknown test case: TC-DEMO-PAY-001. Nothing was applied.');
  });

  it('a hotfix also gets the parent\'s delta', async () => {
    await releases([{ id: 'R1', delta: 'parent: 1\n' }, { id: 'R2', parent: 'R1', delta: delta({ releaseId: 'R2' }) }]);
    claude = async (i) => (await writeOut(i, { 'test-impact.md': impact() }), outcome());
    expect((await settle(await ai.start('demo', 'R2', 'impact'))).status).toBe('succeeded');
    expect(seen[0]!.inputs['parent/delta.yaml']).toBe('parent: 1\n');
    expect(seen[0]!.task).toContain('Judge impact relative to it');
  });

  it('the delta removed before the job runs fails it', async () => {
    await releases([{ id: 'R1', delta: delta() }]);
    let release!: () => void;
    runner.register('blocker', { writesData: false, locks: () => ['project:demo'], run: () => new Promise<void>((r) => (release = r)) });
    const blocker = runner.submit('blocker', 'demo');
    const id = await ai.start('demo', 'R1', 'impact');
    await store.removeFile(`${location({ id: 'R1' })}/delta.yaml`);
    for (let i = 0; i < 100 && !release; i++) await new Promise((r) => setTimeout(r, 10));
    release();
    await settle(blocker);
    const info = await settle(id);
    expect(info.error).toBe('Approve the changes of "Label R1" (delta.yaml) before proposing the test impact.');
    expect(seen).toEqual([]);
  });
});

describe('usage limit, retry and cancel', () => {
  it('a usage limit parks the job; retry starts a fresh one that status follows', async () => {
    await releases([{ id: 'R1' }]);
    claude = async () => outcome({ result: null, limit: { resetsAt: 1797846000, rateLimitType: 'five_hour' } });
    const id = await ai.start('demo', 'R1', 'delta');
    const parked = await settle(id);
    expect(parked.status).toBe('waiting-for-user');
    let st = (await ai.status('demo')).releases['R1']!.delta.job!;
    expect(st).toMatchObject({ id, status: 'waiting-for-user', parked: { message: 'AI quota reached — try again later', until: new Date(1797846000 * 1000).toISOString() } });
    // A parked job is the active one: start does not add another.
    expect(await ai.start('demo', 'R1', 'delta')).toBe(id);

    expect(ai.retry('other', id)).toBeNull();
    claude = async (i) => (await writeOut(i, { 'delta.yaml': delta() }), outcome());
    const next = ai.retry('demo', id)!;
    expect(next).not.toBe(id);
    expect((await settle(next)).status).toBe('succeeded');
    st = (await ai.status('demo')).releases['R1']!.delta.job!;
    expect(st).toMatchObject({ id: next, status: 'succeeded' });
    expect(runner.get(id)).toMatchObject({ status: 'cancelled', error: `Retried as job ${next}` });
    expect(ai.retry('demo', next)).toBeNull();
  });

  it('a retry started elsewhere (job runner) is still followed', async () => {
    await releases([{ id: 'R1' }]);
    claude = async () => outcome({ result: null, limit: { resetsAt: null, rateLimitType: 'five_hour' } });
    const id = await ai.start('demo', 'R1', 'delta');
    await settle(id);
    claude = async (i) => (await writeOut(i, { 'delta.yaml': delta() }), outcome());
    const next = runner.retry(id)!;
    await settle(next);
    expect((await ai.status('demo')).releases['R1']!.delta.job!.id).toBe(next);
  });

  it('cancel works only for this project\'s release jobs', async () => {
    await releases([{ id: 'R1' }]);
    claude = async () => outcome({ result: null, limit: { resetsAt: null, rateLimitType: 'five_hour' } });
    const id = await ai.start('demo', 'R1', 'delta');
    await settle(id);
    runner.register('other', { writesData: false, locks: () => [], run: () => new Promise(() => undefined) });
    const other = runner.submit('other', 'demo');
    expect(ai.cancel('demo', other)).toBe(false);
    expect(ai.cancel('else', id)).toBe(false);
    expect(ai.cancel('demo', id)).toBe(true);
    expect(runner.get(id)!.status).toBe('cancelled');
    expect(ai.cancel('demo', id)).toBe(false);
    runner.cancel(other);
  });
});

describe('Proposals.list', () => {
  it('lists valid proposals of the type, oldest first, leaving out temp, broken and mismatched folders', async () => {
    const times = ['2026-12-24T10:00:00.000Z', '2026-12-24T09:00:00.000Z'];
    const ids = ['a', 'b'];
    const p = new Proposals(() => store, { now: () => new Date(times.shift()!), newId: () => ids.shift()! });
    await p.publish({ slug: 'demo', type: 'release-delta', jobId: 'j1', inputs: ['release:R1'], files: out({ 'delta.yaml': 'x' }) });
    await p.publish({ slug: 'demo', type: 'release-delta', jobId: 'j2', inputs: [], files: out({ 'delta.yaml': 'y' }) });
    const dir = 'apps/demo/proposals/release-delta';
    await store.writeAtomic(`${dir}/.tmp-c/delta.yaml`, 'z');
    await store.writeAtomic(`${dir}/broken/proposal.json`, '{');
    await fs.cp(path.join(root, dir, 'a'), path.join(root, dir, 'copied'), { recursive: true });
    // A test-impact proposal copied into the release-delta folder keeps its type and is left out.
    const other = new Proposals(() => store, { newId: () => 'x' });
    await other.publish({ slug: 'demo', type: 'test-impact', jobId: 'j3', inputs: [], files: out({ 'test-impact.md': 'z' }) });
    await fs.cp(path.join(root, 'apps/demo/proposals/test-impact/x'), path.join(root, dir, 'x'), { recursive: true });
    expect((await p.list('demo', 'release-delta')).map((x) => x.id)).toEqual(['b', 'a']);
    expect((await p.list('demo', 'test-impact')).map((x) => x.id)).toEqual(['x']);
    expect(await p.list('demo', 'script')).toEqual([]);
  });
});

// ---------- API profile: the release jobs on the agent engine with the real wiring (UA-08b) ----------
// Provider answers are hand-written in the recording format (no live run without the QA's OK); the
// profile, key, usage ledger and job runner are the real ones.

describe('release jobs on an API profile: real engine wiring, hand-written Gemini answers (UA-08b)', () => {
  const KEY = 'AIzaSyFAKE-release-0123456789abcdefghij';
  const URL_ = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent';
  let ud: string;
  let profiles: AiProfiles;
  let usage: AiUsageLedger;
  let replay: ReplayFetch;
  /** Runs after each provider answer arrives (a settings change between two turns). */
  let afterAnswer: (() => Promise<void>) | null;
  let profileId: string;

  /** One Gemini answer: the given function calls (the first one signed), with usage. */
  const answer = (n: number, calls: { name: string; args: Record<string, unknown> }[]): Recording => ({
    schema: 1,
    label: `gemini release answer ${n} (hand-written from the API reference)`,
    recordedAt: '2026-12-29T00:00:00.000Z',
    model: 'gemini-test',
    request: { method: 'POST', url: URL_, headers: { 'content-type': 'application/json' }, body: null },
    response: {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        candidates: [{ content: { role: 'model', parts: calls.map((c, i) => ({ functionCall: { id: `fc-${n}-${i}`, name: c.name, args: c.args }, ...(i === 0 ? { thoughtSignature: `sig-${n}==` } : {}) })) }, finishReason: 'STOP', index: 0 }],
        modelVersion: 'gemini-test-001',
        responseId: `r${n}`,
        usageMetadata: { promptTokenCount: 3000, cachedContentTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, totalTokenCount: 3250 },
      },
    },
  });
  const failure = (status: number, error: Record<string, unknown>): Recording => ({
    schema: 1, label: `gemini ${status} (hand-written)`, recordedAt: '2026-12-29T00:00:00.000Z', model: 'gemini-test',
    request: { method: 'POST', url: URL_, headers: {}, body: null },
    response: { status, headers: { 'content-type': 'application/json' }, body: { error } },
  });
  /** Every file under `dir` as text, except the encrypted secrets (the fake crypto here stores them readable). */
  async function allFiles(dir: string, rel = ''): Promise<Record<string, string>> {
    const r: Record<string, string> = {};
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (p === 'ud/secrets') continue;
      if (e.isDirectory()) Object.assign(r, await allFiles(dir, p));
      else r[p] = await fs.readFile(path.join(dir, p), 'latin1');
    }
    return r;
  }

  beforeEach(async () => {
    ud = path.join(root, 'ud');
    await fs.mkdir(ud, { recursive: true });
    const userStore = new FileStore(ud, { gate: new SchemaVersionGate() });
    const crypto: SecretCrypto = {
      isAvailable: async () => true,
      encrypt: async (plain) => Buffer.from(`x:${plain}`, 'utf8'),
      decrypt: async (blob) => ({ value: blob.toString('utf8').slice(2), shouldReEncrypt: false }),
    };
    const secrets = new SecretStore(path.join(ud, 'secrets'), crypto);
    const queue = new SerialQueue();
    profiles = new AiProfiles(userStore, secrets, queue);
    usage = new AiUsageLedger(userStore, queue);
    await profiles.ensure();
    const saved = await profiles.save({ kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' });
    if (!saved.ok || saved.view.state !== 'ok') throw new Error(JSON.stringify(saved));
    profileId = saved.view.profiles.find((v) => v.profile.name === 'Gemini')!.profile.id;
    const origin = 'https://generativelanguage.googleapis.com';
    for (const r of [
      await profiles.setKey(profileId, KEY),
      await profiles.acceptPrivacy(profileId, origin),
      await profiles.recordTest(profileId, { ok: true, message: 'ok', target: { origin, model: 'gemini-test', keyFingerprint: keyFingerprint(KEY), settings: 'gemini/x-goog-api-key' } }),
      await profiles.activate(profileId),
    ]) if (!r.ok) throw new Error(JSON.stringify(r));
    const aiStatus = new AiStatus(profiles, secrets, { status: async () => Promise.reject(new Error('Claude Code is not used here')) }, usage);
    replay = createReplayFetch([]);
    afterAnswer = null;
    const engine = createEngineDeps({
      profiles, secrets, usage, answers: new AiAnswers(userStore, queue),
      fetch: async (url, init) => {
        const res = await replay.fetch(url, init);
        await afterAnswer?.();
        return res;
      },
      userAgent: 'QA-Workbench/test',
      http: { sleep: async () => undefined },
    });
    runner = new JobRunner();
    ai = new ReleaseAi(() => store, new ReleaseNotes(() => store, async () => null, new ProjectQueue()), runner, new Proposals(() => store), { ...deps(), aiCheck: (refresh) => aiStatus.check(refresh), engine });
    ai.register();
  });

  it('release delta: two turns through the file tools end as one pending proposal; usage recorded; Claude Code never runs', async () => {
    await releases([{ id: 'R1', files: { 'notes.md': '# R1\n- Added export to CSV' } }]);
    replay = createReplayFetch([
      answer(1, [{ name: 'write_file', args: { path: 'out/delta.yaml', text: delta() } }]),
      answer(2, [{ name: 'finish', args: {} }]),
    ]);
    const id = await ai.start('demo', 'R1', 'delta');
    const info = await settle(id);
    expect(info.error ?? null).toBeNull();
    expect(info.status).toBe('succeeded');
    expect(seen).toEqual([]);
    expect(replay.remaining()).toBe(0);
    expect(replay.calls.map((c) => [c.method, c.url, c.headers['x-goog-api-key'], c.headers['user-agent']])).toEqual([
      ['POST', URL_, KEY, 'QA-Workbench/test'],
      ['POST', URL_, KEY, 'QA-Workbench/test'],
    ]);
    const first = JSON.stringify(replay.calls[0]!.body);
    expect(first).toContain('=== inputs/notes/note-1.md ===\\n# R1\\n- Added export to CSV');
    expect(first).toContain('=== inputs/release.json ===');
    expect(JSON.stringify(replay.calls[1]!.body)).toContain('"thoughtSignature":"sig-1=="'); // the signed call goes back unchanged

    const st = (await ai.status('demo')).releases['R1']!;
    expect(st.delta.pending.map((p) => p.files)).toEqual([['delta.yaml']]);
    expect(await store.readText(`apps/demo/proposals/release-delta/${st.delta.pending[0]!.id}/delta.yaml`)).toBe(delta());
    expect(await store.exists(`${location({ id: 'R1' })}/delta.yaml`)).toBe(false); // nothing applied before approval
    expect(await usage.today(profileId)).toEqual({ inputTokens: 4000, cachedInputTokens: 2000, cacheWriteTokens: 0, outputTokens: 500, requests: 2 });
    const log = runner.logOf(id);
    expect(log).toEqual(
      expect.arrayContaining([
        '[ai] release-delta: starting Google Gemini gemini-test at generativelanguage.googleapis.com (profile "Gemini", prompt v1, inputs inline)',
        '[ai] turn 1: gemini-test-001, tools, 1 call(s), tokens in 3000 (cached 1000) out 250',
        '[ai] finish: accepted',
        '[ai] 2 turn(s), 6500 tokens',
      ]),
    );
    expect(log.filter((l) => /^\[ai\] http generativelanguage\.googleapis\.com gemini-test: HTTP 200 in \d+ ms \(attempt 1\)$/.test(l))).toHaveLength(2);
  });

  it('test impact: one turn writes test-impact.md and finishes; the ids are checked against the index', async () => {
    await releases([{ id: 'R1', delta: delta() }]);
    await store.writeData('testCase', 'apps/demo/test-cases/TC-DEMO-LOGIN-001.yaml', tc('TC-DEMO-LOGIN-001') as never);
    const md = impact({ 'Re-runs': ['- TC-DEMO-LOGIN-001 — the export touches the login page'] });
    replay = createReplayFetch([answer(1, [{ name: 'write_file', args: { path: 'out/test-impact.md', text: md } }, { name: 'finish', args: {} }])]);
    const id = await ai.start('demo', 'R1', 'impact');
    const info = await settle(id);
    expect(info.error ?? null).toBeNull();
    const st = (await ai.status('demo')).releases['R1']!;
    expect(st.impact.pending.map((p) => p.files)).toEqual([['test-impact.md']]);
    expect(await store.readText(`apps/demo/proposals/test-impact/${st.impact.pending[0]!.id}/test-impact.md`)).toBe(md);
    expect(JSON.stringify(replay.calls[0]!.body)).toContain('TC-DEMO-LOGIN-001');
    expect(runner.logOf(id)).toEqual(expect.arrayContaining(['[ai] test-impact: starting Google Gemini gemini-test at generativelanguage.googleapis.com (profile "Gemini", prompt v1, inputs inline)']));
  });

  it('the profile changes between two turns: the job stops before the next request; nothing applied (§3.11)', async () => {
    await releases([{ id: 'R1' }]);
    replay = createReplayFetch([answer(1, [{ name: 'write_file', args: { path: 'out/delta.yaml', text: delta() } }]), answer(2, [{ name: 'finish', args: {} }])]);
    afterAnswer = async () => {
      afterAnswer = null;
      const r = await profiles.save({ kind: 'gemini', id: profileId, name: 'Gemini', preset: 'gemini', model: 'gemini-other' });
      if (!r.ok) throw new Error(JSON.stringify(r));
    };
    const info = await settle(await ai.start('demo', 'R1', 'delta'));
    expect(info).toMatchObject({ status: 'failed', error: 'The settings of the AI provider changed while the job ran (its model changed), so it stopped before sending the next request. Nothing was applied.' });
    expect(replay.calls).toHaveLength(1);
    expect((await ai.status('demo')).releases['R1']!.delta.pending).toEqual([]);
  });

  it('a refused key fails the job with the fixed text and marks the connection test failed', async () => {
    await releases([{ id: 'R1' }]);
    replay = createReplayFetch([failure(400, { code: 400, message: `API key not valid. Please pass a valid API key. (${KEY})`, status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] })]);
    const info = await settle(await ai.start('demo', 'R1', 'delta'));
    expect(info).toMatchObject({ status: 'failed', error: GEMINI_AUTH_TEXT });
    const read = await profiles.read();
    if (!read.ok) throw new Error(read.problem);
    expect(read.file.profiles.find((p) => p.id === profileId)!.lastTest).toMatchObject({ ok: false, message: GEMINI_AUTH_TEXT, origin: 'https://generativelanguage.googleapis.com', model: 'gemini-test' });
  });

  it('the key never reaches a log, job record, workspace, proposal, release folder or settings file (design §4 row 4)', async () => {
    await releases([{ id: 'R1' }, { id: 'R2', date: '2026-12-21' }]);
    replay = createReplayFetch([
      answer(1, [{ name: 'write_file', args: { path: 'out/delta.yaml', text: delta() } }, { name: 'finish', args: {} }]),
      // A provider text that quotes the key: scrubbed in the error, and the failed job's workspace is kept.
      failure(400, { code: 400, message: `Invalid JSON payload received for request with key ${KEY}`, status: 'INVALID_ARGUMENT' }),
    ]);
    const ok = await settle(await ai.start('demo', 'R1', 'delta'));
    const bad = await settle(await ai.start('demo', 'R2', 'delta'));
    expect(ok.status).toBe('succeeded');
    expect(bad.status).toBe('failed');
    expect(bad.error).toContain('***');
    expect(bad.error).toMatch(/Nothing was applied\.$/);
    expect(await fs.readdir(path.join(root, '.jobs'))).toContain(bad.id); // kept for diagnosis, scanned below

    const secrets = [KEY, KEY.slice(0, 16), KEY.slice(-16)];
    const places: Record<string, string> = {
      'job logs': JSON.stringify([runner.logOf(ok.id), runner.logOf(bad.id)]),
      'job records': JSON.stringify([runner.get(ok.id), runner.get(bad.id)]),
      'request URLs and bodies': JSON.stringify(replay.calls.map((c) => [c.url, c.body])),
      ...(await allFiles(root)),
    };
    expect(Object.keys(places)).toEqual(expect.arrayContaining(['ud/ai-profiles.json', 'ud/ai-usage.json']));
    expect(Object.keys(places).some((p) => p.startsWith(`.jobs/${bad.id}/`))).toBe(true);
    expect(Object.keys(places).some((p) => p.startsWith('apps/demo/proposals/release-delta/'))).toBe(true);
    const leaks = Object.entries(places).filter(([, text]) => secrets.some((k) => text.includes(k))).map(([where]) => where);
    expect(leaks).toEqual([]);
    // The scan does find the key where it is meant to be (the test's fake encryption stores it readable).
    const stored = await Promise.all((await fs.readdir(path.join(ud, 'secrets'))).map((n) => fs.readFile(path.join(ud, 'secrets', n), 'utf8')));
    expect(stored.some((t) => t.includes(Buffer.from(`x:${KEY}`).toString('base64')) || t.includes(KEY))).toBe(true);
    expect(replay.calls.every((c) => c.headers['x-goog-api-key'] === KEY)).toBe(true); // only in the auth header
  });
});
