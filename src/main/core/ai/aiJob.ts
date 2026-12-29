// One AI task from start to proposal (F2-02b, design §2 flow 2, §3.1, FRS §3.4; dispatch by profile kind:
// UA-08a, Universal AI design §2.2, §3.7, §3.11). Runs inside a job that holds the project lock
// (JobRunner, projectLock), so source sync and other AI jobs wait.
// 1. Readiness and the profile snapshot from one read (AiStatus.check, G3r B2): not ready -> the first
//    blocker. The job dispatches on this snapshot only; activating another profile later has no effect.
//    An API profile's job is refused here, before anything is built, when the engine cannot run it
//    (task type, browser task, PDF input, engine not wired).
// 2. Workspace + source/ baseline (JobWorkspaces).
// 3. One round: Claude Code -> runClaude (settings, start gate, stream), unchanged; API kinds -> the agent
//    engine with the file tools, the task type's system prompt and TASK.md plus the inputs (inline when
//    they fit), on an adapter made for this job from the snapshot (UA-08b).
// 4. Status mapping (aiOutcome): usage limit / quota / daily cap -> JobWaitError (waiting-for-user,
//    retryable as a fresh job); Claude sign-in problem -> AI status refreshed, failed; key refused by an
//    API provider -> its connection test marked failed, failed; anything else -> failed.
// 5. End gates (both paths): source/ unchanged against the baseline; out/ non-empty, plain files, and
//    accepted by the task type's validator.
// 6. out/ becomes proposals/<type>/<id>/ (pending-approval); the workspace is deleted.
// Any failure: nothing is applied and the workspace is kept for 7 days for diagnosis (sweep). A usage
// limit is not a failure: its workspace is removed when the job parks.
import * as fs from 'node:fs/promises';
import type { FileStore } from '../fileStore';
import { JobError, JobWaitError, type JobContext } from '../jobs/jobRunner';
import { compareBaselines, type SourceBaseline } from '../source/sourceSync';
import { classifyEngineError, classifyEngineResult, classifyOutcome, QUOTA_MESSAGE, SIGN_IN_MESSAGE, type AiVerdict } from './aiOutcome';
import type { AiCheck } from './aiStatus';
import { runClaude, type ClaudeRunInput, type ClaudeRunOutcome } from './claudeAdapter';
import type { InvocationFiles } from './claudeInvocation';
import { AgentEngine, buildFirstMessage, inlineFits, inputListMessage, type EngineStats } from './engine/agentEngine';
import { FILE_TOOLS } from './engine/fileTools';
import { ENGINE_TASK_TYPES, PROMPT_VERSION, systemPrompt, type EngineTaskType } from './engine/prompts';
import { ToolRegistry } from './engine/toolRegistry';
import type { ProviderAdapter } from './engine/types';
import type { JobWorkspace, JobWorkspaces, WorkspaceInput } from './jobWorkspace';
import { takeSnapshot, type ApiSnapshot, type ClaudeCodeSnapshot } from './profileSnapshot';
import { OutputError, type OutFile, type OutLimits, type ProposalType, type Proposals } from './proposals';

export interface AiTask {
  slug: string;
  type: ProposalType;
  /** TASK.md */
  task: string;
  inputs: WorkspaceInput[];
  /** References recorded in proposal.json (doc entry ids, release ids, test case ids, ...). */
  inputRefs: string[];
  /** Claude Code turns; the engine has its own per task type (ENGINE_TURNS, G3r m8). */
  maxTurns: number;
  /** Knowledge tasks: source/ is added read-only. */
  useSource?: boolean;
  /** Knowledge tasks on the engine: the project's editable source exclusions (the fixed ones always apply). */
  sourceExcludes?: readonly string[];
  /** Browser tasks: the MCP server settings (F2-01c). Claude Code only in this version. */
  browser?: ClaudeRunInput['browser'];
  /** The type's output check; problems fail the job. */
  validateOut(files: OutFile[]): string[];
  outLimits?: OutLimits;
}

export interface AiTaskResult {
  proposalId: string;
  proposalRel: string;
  contentHash: string;
  files: string[];
}

/** What the engine path needs from the composition root (engineWiring.ts, UA-08b). */
export interface EngineDeps {
  /**
   * A provider adapter for this job, made from the snapshot: one instance per job (some adapters keep
   * per-conversation state). Before each request it re-checks the stored profile against the snapshot
   * and decrypts the key from the snapshot's reference (§3.11); after each response it records usage.
   */
  adapter(ctx: JobContext<unknown>, snapshot: ApiSnapshot): Promise<ProviderAdapter>;
  /** The provider refused the key during the job: the profile's connection test is marked failed (§3.7). */
  keyRefused(snapshot: ApiSnapshot, message: string): Promise<void>;
  /** The daily token cap (§3.10), checked before every request: a text when reached (the job waits until local midnight), else null. */
  dailyCap(snapshot: ApiSnapshot): Promise<string | null>;
  /** Turns of a proposal's job answered by a provider fallback model (D-6), kept on this machine for the review screen (§3.4d). */
  fallbackAnswers(proposalId: string, snapshot: ApiSnapshot, stats: EngineStats): Promise<void>;
  now?: () => Date;
}

export interface AiJobDeps {
  store: () => FileStore;
  workspaces: JobWorkspaces;
  proposals: Proposals;
  /** SourceSync.baseline */
  baseline: (ctx: JobContext<unknown>, slug: string) => Promise<SourceBaseline>;
  /** Readiness and the active profile from one read (AiStatus.check). */
  aiCheck: (refresh?: boolean) => Promise<AiCheck>;
  files: InvocationFiles;
  platform: NodeJS.Platform;
  home: string;
  userData: string;
  /** jobEnv(...) for this job. */
  env: () => Record<string, string>;
  run?: (ctx: JobContext<unknown>, i: ClaudeRunInput) => Promise<ClaudeRunOutcome>;
  /** API profiles; without it their jobs are refused before anything is sent. */
  engine?: EngineDeps;
}

/** Engine budget (design §3.3; G3r m8, M5). Defaults [inferred], to be tuned with the eval (UA-16). */
export const ENGINE_TURNS: Readonly<Record<EngineTaskType, number>> = { 'release-delta': 40, 'test-impact': 40 };
export const ENGINE_WALL_MS = 15 * 60_000;
export const ENGINE_MAX_TOKENS = 2_000_000;

const CLAUDE_CODE_ONLY = 'Make the Claude Code profile active in Settings to run it.';
export const ENGINE_NOT_WIRED_TEXT = `AI providers with an API key cannot run jobs in this version yet. ${CLAUDE_CODE_ONLY}`;
/** Bytes read from each input to tell text from binary (as the read_file tool does). */
const HEAD_BYTES = 8192;

const isEngineTaskType = (type: string): type is EngineTaskType => (ENGINE_TASK_TYPES as readonly string[]).includes(type);

/** Why the engine cannot run this task; null when it can. Checked before the workspace is built. */
function engineRefusal(d: AiJobDeps, t: AiTask): string | null {
  if (!d.engine) return ENGINE_NOT_WIRED_TEXT;
  if (!isEngineTaskType(t.type)) return `This AI task (${t.type}) runs only on Claude Code in this version. ${CLAUDE_CODE_ONLY}`;
  if (t.browser) return `Browser tasks run only on Claude Code in this version. ${CLAUDE_CODE_ONLY}`;
  const pdf = t.inputs.find((i) => /\.pdf$/i.test(i.as));
  if (pdf) return `${pdf.as} is a PDF. AI providers with an API key read text only in this version: use the notes as Word (.docx), Markdown or text, or make the Claude Code profile active.`;
  return null;
}

export async function runAiTask(ctx: JobContext<unknown>, d: AiJobDeps, t: AiTask): Promise<AiTaskResult> {
  const taken = takeSnapshot(await d.aiCheck());
  if (!taken.ok) throw new JobError(taken.message);
  const snap = taken.snapshot;
  if (snap.kind !== 'claude-code') {
    const refused = engineRefusal(d, t);
    if (refused) throw new JobError(refused);
  }
  const store = d.store();
  const ws = await d.workspaces.create(ctx, { slug: t.slug, type: t.type, task: t.task, inputs: t.inputs });
  if (t.useSource && !ws.meta.baseline.present) throw new JobError('This task reads the application source, but the project has no source/ checkout. Pull the source first.');
  const sourceDir = t.useSource ? store.resolve(store.projectPath(t.slug, 'source')) : null;

  const verdict = snap.kind === 'claude-code' ? await claudeRound(ctx, d, t, snap, ws, store.root, sourceDir) : await engineRound(ctx, d, t, snap, ws, store, sourceDir);
  if (verdict.kind === 'usage-limit') {
    ctx.log(`[ai] usage limit reached${verdict.resetsAt ? `; resets ${verdict.resetsAt.toISOString()}` : ''}`);
    // Not a failure to diagnose: a retry builds a fresh workspace, so this one goes now.
    await d.workspaces.remove(ctx.jobId).catch((e: unknown) => ctx.log(`[ai] workspace not removed: ${(e as Error).message}`));
    throw new JobWaitError(verdict.message ?? QUOTA_MESSAGE, verdict.resetsAt);
  }
  if (verdict.kind === 'signed-out') {
    await d.aiCheck(true).catch(() => undefined);
    throw new JobError(SIGN_IN_MESSAGE);
  }
  if (verdict.kind === 'key-refused') {
    if (snap.kind !== 'claude-code') await d.engine?.keyRefused(snap, verdict.message).catch((e: unknown) => ctx.log(`[ai] connection test not marked failed: ${(e as Error).message}`));
    throw new JobError(verdict.message);
  }
  if (verdict.kind === 'failed') throw new JobError(verdict.message);

  // End gate 3: source/ unchanged (checked for every task: a change is never expected).
  const changed = compareBaselines(ws.meta.baseline, await d.baseline(ctx, t.slug));
  if (changed.length) throw new JobError(`The AI job changed source/ (${changed.join('; ')}); nothing was applied.`);

  // End gate 2: the output.
  let files: OutFile[];
  try {
    files = await d.proposals.collectOut(ws.rel, t.outLimits);
  } catch (e) {
    if (e instanceof OutputError) throw new JobError(`${e.message} Nothing was applied.`);
    throw e;
  }
  if (files.length === 0) throw new JobError('The AI produced no output; nothing was applied.');
  const problems = t.validateOut(files);
  if (problems.length) throw new JobError(`The AI output is invalid: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? ` (and ${problems.length - 5} more)` : ''}. Nothing was applied.`);

  ctx.signal.throwIfAborted();
  const p = await d.proposals.publish({ slug: t.slug, type: t.type, jobId: ctx.jobId, inputs: t.inputRefs, files });
  ctx.log(`[ai] proposal ${p.id}: ${files.length} file(s), pending approval`);
  if (snap.kind !== 'claude-code' && verdict.kind === 'done' && verdict.stats.fallbackTurns > 0) {
    await d.engine?.fallbackAnswers(p.id, snap, verdict.stats).catch((e: unknown) => ctx.log(`[ai] fallback answers not recorded: ${(e as Error).message}`));
  }
  await d.workspaces.remove(ctx.jobId).catch((e: unknown) => ctx.log(`[ai] workspace not removed: ${(e as Error).message}`));
  return { proposalId: p.id, proposalRel: p.rel, contentHash: p.contentHash, files: files.map((f) => f.path) };
}

/** Claude Code: today's restricted round, unchanged (rev 4). */
async function claudeRound(ctx: JobContext<unknown>, d: AiJobDeps, t: AiTask, snap: ClaudeCodeSnapshot, ws: JobWorkspace, dataRoot: string, sourceDir: string | null): Promise<AiVerdict> {
  ctx.log(`[ai] ${t.type}: starting Claude Code (${snap.version ?? 'unknown version'})`);
  const outcome = await (d.run ?? runClaude)(ctx, {
    binary: snap.binary,
    invocation: {
      platform: d.platform,
      home: d.home,
      userData: d.userData,
      dataRoot,
      workspace: ws.dir,
      jobId: ctx.jobId,
      maxTurns: t.maxTurns,
      mode: 'restricted',
      sourceDir,
    },
    browser: t.browser ?? null,
    env: d.env(),
    files: d.files,
  });
  return classifyOutcome(outcome, t.maxTurns);
}

/** API kinds: one agent-engine round on an adapter made for this job from the snapshot. */
async function engineRound(ctx: JobContext<unknown>, d: AiJobDeps, t: AiTask, snap: ApiSnapshot, ws: JobWorkspace, store: FileStore, sourceDir: string | null): Promise<AiVerdict> {
  const engine = d.engine as EngineDeps; // engineRefusal checked it
  const type = t.type as EngineTaskType; // engineRefusal checked it
  const first = await firstMessage(store, ws, t.task, snap.contextTokens);
  ctx.log(`[ai] ${t.type}: starting ${snap.provider} ${snap.model} at ${snap.host} (profile ${JSON.stringify(snap.name)}, prompt v${PROMPT_VERSION}, inputs ${first.inlined ? 'inline' : 'listed'})`);
  const tools = new ToolRegistry(FILE_TOOLS);
  try {
    const adapter = await engine.adapter(ctx, snap);
    const r = await new AgentEngine({
      adapter,
      model: snap.model,
      system: systemPrompt(type, tools.specs(), { source: sourceDir !== null }),
      firstMessage: first.text,
      tools,
      toolCtx: {
        workspace: ws.dir,
        source: sourceDir,
        sourceExcludes: t.sourceExcludes ?? [],
        signal: ctx.signal,
        finish: () => outProblems(d, ws, t),
      },
      budget: { maxTurns: ENGINE_TURNS[type], wallMs: ENGINE_WALL_MS, maxTokens: ENGINE_MAX_TOKENS, contextTokens: snap.contextTokens, maxOutputTokens: snap.maxOutputTokens },
      beforeRequest: () => engine.dailyCap(snap),
      signal: ctx.signal,
      log: (line) => ctx.log(`[ai] ${line}`),
    }).run();
    ctx.log(`[ai] ${r.turns} turn(s), ${r.usedTokens} tokens${r.usageEstimated ? ' (partly estimated)' : ''}`);
    if (r.fallbackTurns > 0) {
      // §3.4d: never silent. The profile's model declined; a provider fallback model answered.
      const by = Object.entries(r.fallbackModels).map(([m, n]) => `${m} (${n})`).join(', ');
      ctx.log(`[ai] ${snap.model} declined ${r.fallbackTurns} of ${r.turns} turn(s); answered by ${by}`);
    }
    return classifyEngineResult(r, engine.now?.() ?? new Date());
  } catch (e) {
    const v = classifyEngineError(e);
    if (v === null) throw e;
    ctx.log(`[ai] provider error: ${(e as Error).name}`);
    return v;
  }
}

/** The output check behind the finish tool: the same rules as the end gate, as a list for the model. */
async function outProblems(d: AiJobDeps, ws: JobWorkspace, t: AiTask): Promise<string[]> {
  let files: OutFile[];
  try {
    files = await d.proposals.collectOut(ws.rel, t.outLimits);
  } catch (e) {
    if (e instanceof OutputError) return [e.message];
    throw e;
  }
  if (files.length === 0) return ['out/ is empty. Write the result files with write_file, then call finish.'];
  return t.validateOut(files);
}

/**
 * TASK.md plus the inputs: inline when they fit in 40 % of the context, else listed for the file tools
 * (G3b M2). Sizes come from the workspace record, so large inputs are never read into memory here. A
 * binary input refuses the job before anything is sent: the engine reads text only.
 */
async function firstMessage(store: FileStore, ws: JobWorkspace, task: string, contextTokens: number): Promise<{ text: string; inlined: boolean }> {
  const rel = (as: string): string => `${ws.rel}/inputs/${as}`;
  for (const i of ws.meta.inputs) {
    const head = Buffer.alloc(Math.min(HEAD_BYTES, i.bytes));
    const fh = await fs.open(store.resolve(rel(i.as)), 'r');
    try {
      await fh.read(head, 0, head.length, 0);
    } finally {
      await fh.close();
    }
    if (head.includes(0)) throw new JobError(`inputs/${i.as} is not a text file. AI providers with an API key read text only in this version; nothing was sent.`);
  }
  const sized = ws.meta.inputs.map((i) => ({ name: i.as, size: i.bytes }));
  if (sized.length > 0 && !inlineFits(sized, contextTokens)) return { text: inputListMessage(task, sized), inlined: false };
  const texts: { name: string; text: string }[] = [];
  for (const i of ws.meta.inputs) texts.push({ name: i.as, text: (await store.readBytes(rel(i.as))).toString('utf8') });
  return buildFirstMessage(task, texts, contextTokens);
}
