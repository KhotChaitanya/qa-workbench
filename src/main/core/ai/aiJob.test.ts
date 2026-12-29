import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { JobRunner, projectLock } from '../jobs/jobRunner';
import type { SourceBaseline } from '../source/sourceSync';
import { runAiTask, type AiJobDeps, type AiTask } from './aiJob';
import type { ClaudeRunInput, ClaudeRunOutcome } from './claudeAdapter';
import { InvocationFiles } from './claudeInvocation';
import type { ResultEvent } from './claudeStream';
import type { ClaudeStatusView } from './claudeStatus';
import { JobWorkspaces } from './jobWorkspace';
import { Proposals } from './proposals';

const okResult: ResultEvent = { kind: 'result', subtype: 'success', isError: false, numTurns: 3, durationMs: 1000, costUsd: 0.1, terminalReason: 'completed', apiErrorStatus: null, deniedTools: [], text: 'Done.' };
const outcome = (over: Partial<ClaudeRunOutcome> = {}): ClaudeRunOutcome => ({ init: {}, result: okResult, rateLimits: [], retries: [], deniedTools: [], limit: null, exit: { code: 0, signal: null, stopped: false, timedOut: false }, ...over });
const status = (over: Partial<ClaudeStatusView> = {}): ClaudeStatusView => ({
  checkedAt: '2026-12-24T08:00:00Z',
  binary: { path: '/bin/claude', source: 'ide' },
  binaryProblem: null,
  version: '2.1.348',
  versionState: 'ok',
  auth: 'signed-in',
  authMethod: 'claude.ai',
  personal: { exists: false, exclusionVerified: true, accepted: false },
  available: true,
  blockers: [],
  warnings: [],
  min: '2.1.348',
  maxTested: '2.1.348',
  ...over,
});

let root: string;
let store: FileStore;
let base: SourceBaseline;
let baselineCalls: number;
let afterBaseline: SourceBaseline | null;
let seenInput: ClaudeRunInput | null;
let statusCalls: (boolean | undefined)[];
let runner: JobRunner;

const deps = (run: (i: ClaudeRunInput) => Promise<ClaudeRunOutcome>, st: ClaudeStatusView = status()): AiJobDeps => {
  const baseline = async () => {
    baselineCalls++;
    return baselineCalls > 1 && afterBaseline ? afterBaseline : base;
  };
  return {
    store: () => store,
    workspaces: new JobWorkspaces(() => store, baseline),
    proposals: new Proposals(() => store, { newId: () => 'p-1' }),
    baseline,
    aiStatus: async (refresh?: boolean) => {
      statusCalls.push(refresh);
      return st;
    },
    files: new InvocationFiles(path.join(root, 'ud')),
    platform: 'darwin',
    home: '/Users/qa',
    userData: path.join(root, 'ud'),
    env: () => ({ PATH: '/usr/bin' }),
    run: async (_ctx, i) => {
      seenInput = i;
      return run(i);
    },
  };
};
const writeOut = async (i: ClaudeRunInput, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    const abs = path.join(i.invocation.workspace, 'out', p);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, text);
  }
};
const task = (over: Partial<AiTask> = {}): AiTask => ({
  slug: 'demo',
  type: 'test-cases',
  task: 'Write test cases for login.',
  inputs: [{ as: 'brief.md', text: '# Login' }],
  inputRefs: ['DOC-1'],
  maxTurns: 30,
  validateOut: (files) => (files.some((f) => f.path === 'cases.json') ? [] : ['cases.json is missing']),
  ...over,
});
/** Runs the task as a real job (project lock) and returns the final or parked job info. */
const runJob = async (d: AiJobDeps, t: AiTask = task()) => {
  runner = new JobRunner();
  runner.register('ai', { writesData: true, locks: (p) => [projectLock(p!)], run: (ctx) => runAiTask(ctx, d, t) });
  const id = runner.submit('ai', 'demo');
  for (let i = 0; i < 200; i++) {
    const s = runner.get(id)!.status;
    if (s !== 'queued' && s !== 'running') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  return { id, info: runner.get(id)!, log: runner.logOf(id) };
};
const jobsDir = () => fs.readdir(path.join(root, '.jobs')).catch(() => [] as string[]);
const proposalsDir = () => fs.readdir(path.join(root, 'apps/demo/proposals/test-cases')).catch(() => [] as string[]);

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-aijob-')));
  store = new FileStore(root);
  await fs.mkdir(path.join(root, 'apps', 'demo'), { recursive: true });
  base = { present: false, head: null, statusHash: 'h0', status: [], writable: [] };
  baselineCalls = 0;
  afterBaseline = null;
  seenInput = null;
  statusCalls = [];
  runner = new JobRunner();
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('runAiTask', () => {
  it('success: out/ becomes a pending proposal, the workspace is removed', async () => {
    const { info, log } = await runJob(deps(async (i) => (await writeOut(i, { 'cases.json': '[]', 'notes.md': 'n' }), outcome())));
    expect(info.status).toBe('succeeded');
    expect(info.result).toMatchObject({ proposalId: 'p-1', proposalRel: 'apps/demo/proposals/test-cases/p-1', files: ['cases.json', 'notes.md'] });
    expect(await store.readData('proposal', 'apps/demo/proposals/test-cases/p-1/proposal.json')).toMatchObject({ jobId: info.id, inputs: ['DOC-1'], status: 'pending-approval', type: 'test-cases' });
    expect(await jobsDir()).toEqual([]);
    expect(log).toContain('[ai] proposal p-1: 2 file(s), pending approval');
    expect(baselineCalls).toBe(2);
  });

  it('passes the right invocation to the Claude round', async () => {
    await runJob(deps(async (i) => (await writeOut(i, { 'cases.json': '[]' }), outcome())));
    expect(seenInput).toMatchObject({
      binary: '/bin/claude',
      invocation: { platform: 'darwin', home: '/Users/qa', userData: path.join(root, 'ud'), dataRoot: root, maxTurns: 30, mode: 'restricted', sourceDir: null },
      browser: null,
      env: { PATH: '/usr/bin' },
    });
    expect(seenInput!.invocation.workspace).toBe(path.join(root, '.jobs', seenInput!.invocation.jobId));
  });

  it('AI not available: fails with the first blocker, nothing is created', async () => {
    const { info } = await runJob(deps(async () => outcome(), status({ available: false, blockers: ['Sign in to Claude Code to enable AI features', 'other'] })));
    expect(info).toMatchObject({ status: 'failed', error: 'Sign in to Claude Code to enable AI features' });
    expect(await jobsDir()).toEqual([]);
    const { info: noBinary } = await runJob(deps(async () => outcome(), status({ binary: null, blockers: [] })));
    expect(noBinary.error).toBe('Sign in to Claude Code to enable AI features');
  });

  it('usage limit: the job parks (waiting-for-user) without its lock and can be retried', async () => {
    const { id, info } = await runJob(deps(async () => outcome({ result: null, limit: { resetsAt: 1797846000, rateLimitType: 'five_hour' } })));
    expect(info).toMatchObject({ status: 'waiting-for-user', parked: { message: 'AI quota reached — try again later', until: '2026-12-21T09:40:00.000Z' } });
    expect(await proposalsDir()).toEqual([]);
    expect(await jobsDir()).toEqual([]); // nothing to diagnose: the retry gets a fresh workspace
    const next = runner.retry(id)!;
    expect(runner.get(next)!.status).toBe('running'); // the project lock was free
    for (let i = 0; i < 200 && runner.get(next)!.status === 'running'; i++) await new Promise((r) => setTimeout(r, 10));
    expect(runner.get(next)).toMatchObject({ status: 'waiting-for-user', retryOf: id }); // same limit again: parks again
  });

  it('signed out during the job: status refreshed, failed', async () => {
    const { info } = await runJob(deps(async () => outcome({ result: { ...okResult, isError: true, subtype: 'error_during_execution', apiErrorStatus: 401, text: '' } })));
    expect(info).toMatchObject({ status: 'failed', error: 'Sign in to Claude Code to enable AI features' });
    expect(statusCalls).toEqual([undefined, true]);
  });

  it('an error result fails the job, nothing applied, workspace kept for diagnosis', async () => {
    const { info } = await runJob(deps(async (i) => (await writeOut(i, { 'cases.json': '[]' }), outcome({ result: { ...okResult, isError: true, subtype: 'error_max_turns', text: '' } }))));
    expect(info).toMatchObject({ status: 'failed', error: 'The AI needed more than 30 turns and was stopped; nothing was applied.' });
    expect(await proposalsDir()).toEqual([]);
    expect((await jobsDir()).sort()).toEqual([info.id, `${info.id}.json`].sort());
  });

  it('end gate: source/ changed during the job', async () => {
    afterBaseline = { ...base, statusHash: 'h1', status: ['?? src/x.ts'] };
    const { info } = await runJob(deps(async (i) => (await writeOut(i, { 'cases.json': '[]' }), outcome())));
    expect(info.status).toBe('failed');
    expect(info.error).toMatch(/^The AI job changed source\/ \(source\/ files changed: now \?\? src\/x\.ts\); nothing was applied\.$/);
    expect(await proposalsDir()).toEqual([]);
  });

  it('end gate: no output, invalid output, unplain output', async () => {
    expect((await runJob(deps(async () => outcome()))).info.error).toBe('The AI produced no output; nothing was applied.');
    expect((await runJob(deps(async (i) => (await writeOut(i, { 'other.json': '{}' }), outcome())))).info.error).toBe('The AI output is invalid: cases.json is missing. Nothing was applied.');
    expect((await runJob(deps(async (i) => (await writeOut(i, { '.hidden': 'x', 'cases.json': '[]' }), outcome())))).info.error).toBe('out/.hidden is not a plain file name. Nothing was applied.');
    expect(await proposalsDir()).toEqual([]);
  });

  it('many validation problems are summarised', async () => {
    const problems = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const { info } = await runJob(deps(async (i) => (await writeOut(i, { 'cases.json': '[]' }), outcome())), task({ validateOut: () => problems }));
    expect(info.error).toBe('The AI output is invalid: a; b; c; d; e (and 2 more). Nothing was applied.');
  });

  it('Knowledge tasks pass the source folder and need a checkout', async () => {
    const { info } = await runJob(deps(async () => outcome()), task({ useSource: true }));
    expect(info.error).toMatch(/no source\/ checkout/);
    expect(seenInput).toBeNull();
    base = { ...base, present: true, head: 'abc' };
    await runJob(deps(async (i) => (await writeOut(i, { 'cases.json': '[]' }), outcome())), task({ useSource: true }));
    expect(seenInput!.invocation.sourceDir).toBe(path.join(root, 'apps', 'demo', 'source'));
  });

  it('browser settings are passed through', async () => {
    const browser = { node: '/rt/node', gateScript: '/rt/g.cjs', pwDir: '/rt/pw', proxyPort: 4000, storageState: null, env: {} };
    await runJob(deps(async (i) => (await writeOut(i, { 'cases.json': '[]' }), outcome())), task({ browser }));
    expect(seenInput!.browser).toEqual(browser);
  });
});
