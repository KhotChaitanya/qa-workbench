// One AI task from start to proposal (F2-02b, design §2 flow 2, §3.1, FRS §3.4). Runs inside a job that
// holds the project lock (JobRunner, projectLock), so source sync and other AI jobs wait.
// 1. AI must be available (ClaudeStatus): otherwise the first blocker, e.g. "Sign in to Claude Code ...".
// 2. Workspace + source/ baseline (JobWorkspaces).
// 3. One restricted Claude round (runClaude: settings, start gate, stream).
// 4. Status mapping (aiOutcome): usage limit -> JobWaitError (waiting-for-user, retryable as a fresh
//    job); sign-in problem -> AI status refreshed, job failed; any other error -> failed.
// 5. End gates: source/ unchanged against the baseline; out/ non-empty, plain files, and accepted by the
//    task type's validator (ajv schemas per type arrive with the tasks, F2-03 onwards).
// 6. out/ becomes proposals/<type>/<id>/ (pending-approval); the workspace is deleted.
// Any failure: nothing is applied and the workspace is kept for 7 days for diagnosis (sweep). A usage
// limit is not a failure: its workspace is removed when the job parks.
import type { FileStore } from '../fileStore';
import { JobError, JobWaitError, type JobContext } from '../jobs/jobRunner';
import { compareBaselines, type SourceBaseline } from '../source/sourceSync';
import { classifyOutcome, QUOTA_MESSAGE, SIGN_IN_MESSAGE } from './aiOutcome';
import { runClaude, type ClaudeRunInput, type ClaudeRunOutcome } from './claudeAdapter';
import type { InvocationFiles } from './claudeInvocation';
import type { ClaudeStatusView } from './claudeStatus';
import type { JobWorkspaces, WorkspaceInput } from './jobWorkspace';
import { OutputError, type OutFile, type OutLimits, type ProposalType, type Proposals } from './proposals';

export interface AiTask {
  slug: string;
  type: ProposalType;
  /** TASK.md */
  task: string;
  inputs: WorkspaceInput[];
  /** References recorded in proposal.json (doc entry ids, release ids, test case ids, ...). */
  inputRefs: string[];
  maxTurns: number;
  /** Knowledge tasks: source/ is added read-only. */
  useSource?: boolean;
  /** Browser tasks: the MCP server settings (F2-01c). */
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

export interface AiJobDeps {
  store: () => FileStore;
  workspaces: JobWorkspaces;
  proposals: Proposals;
  /** SourceSync.baseline */
  baseline: (ctx: JobContext<unknown>, slug: string) => Promise<SourceBaseline>;
  aiStatus: (refresh?: boolean) => Promise<ClaudeStatusView>;
  files: InvocationFiles;
  platform: NodeJS.Platform;
  home: string;
  userData: string;
  /** jobEnv(...) for this job. */
  env: () => Record<string, string>;
  run?: (ctx: JobContext<unknown>, i: ClaudeRunInput) => Promise<ClaudeRunOutcome>;
}

export async function runAiTask(ctx: JobContext<unknown>, d: AiJobDeps, t: AiTask): Promise<AiTaskResult> {
  const status = await d.aiStatus();
  if (!status.available || !status.binary) throw new JobError(status.blockers[0] ?? SIGN_IN_MESSAGE);
  const store = d.store();
  const ws = await d.workspaces.create(ctx, { slug: t.slug, type: t.type, task: t.task, inputs: t.inputs });
  if (t.useSource && !ws.meta.baseline.present) throw new JobError('This task reads the application source, but the project has no source/ checkout. Pull the source first.');

  ctx.log(`[ai] ${t.type}: starting Claude Code (${status.version ?? 'unknown version'})`);
  const outcome = await (d.run ?? runClaude)(ctx, {
    binary: status.binary.path,
    invocation: {
      platform: d.platform,
      home: d.home,
      userData: d.userData,
      dataRoot: store.root,
      workspace: ws.dir,
      jobId: ctx.jobId,
      maxTurns: t.maxTurns,
      mode: 'restricted',
      sourceDir: t.useSource ? store.resolve(store.projectPath(t.slug, 'source')) : null,
    },
    browser: t.browser ?? null,
    env: d.env(),
    files: d.files,
  });

  const verdict = classifyOutcome(outcome, t.maxTurns);
  if (verdict.kind === 'usage-limit') {
    ctx.log(`[ai] usage limit reached${verdict.resetsAt ? `; resets ${verdict.resetsAt.toISOString()}` : ''}`);
    // Not a failure to diagnose: a retry builds a fresh workspace, so this one goes now.
    await d.workspaces.remove(ctx.jobId).catch((e: unknown) => ctx.log(`[ai] workspace not removed: ${(e as Error).message}`));
    throw new JobWaitError(QUOTA_MESSAGE, verdict.resetsAt);
  }
  if (verdict.kind === 'signed-out') {
    await d.aiStatus(true).catch(() => undefined);
    throw new JobError(SIGN_IN_MESSAGE);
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
  await d.workspaces.remove(ctx.jobId).catch((e: unknown) => ctx.log(`[ai] workspace not removed: ${(e as Error).message}`));
  return { proposalId: p.id, proposalRel: p.rel, contentHash: p.contentHash, files: files.map((f) => f.path) };
}
