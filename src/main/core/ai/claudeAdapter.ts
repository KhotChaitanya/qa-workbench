// ClaudeAdapter run (F2-02a, design §2 flow 2 steps 4–6, §3.1): one restricted Claude Code round.
// 1. Builds and writes the job settings (and, for browser jobs, the MCP config) under <userData>/claude.
// 2. Spawns the CLI in the workspace (argv array, stdin closed, allow-listed env, own process group);
//    cancel, timeout and drift stop the tree SIGINT -> SIGTERM -> SIGKILL (10 s apart).
// 3. Parses the stream: raw lines never reach the job log, only summarize() lines.
// 4. Start gate on system/init; a tool call, text or result before init is drift too. Drift stops the
//    tree at once and fails the job with "Claude configuration drift: ...".
// 5. Usage limit (F2-02b, design §3.1 status mapping): a rate_limit_event whose status is `rejected`
//    means a subscription window is used up until resetsAt; the CLI is stopped at once and the outcome
//    carries `limit` (aiOutcome maps it to waiting-for-user). Transient 429s arrive as api_retry instead
//    and the CLI retries them itself.
// 6. Always deletes the per-job files. End gates and the proposal are aiJob.ts.
import * as fsp from 'node:fs/promises';
import type { ExitInfo } from '../jobs/processTree';
import { JobError, type JobContext } from '../jobs/jobRunner';
import { runProcess, TIMEOUTS } from '../jobs/runProcess';
import { buildArgs, buildSettings, type InvocationFiles, type InvocationInput } from './claudeInvocation';
import { parseStreamLine, summarize, type ApiRetryEvent, type RateLimitEvent, type ResultEvent } from './claudeStream';
import { buildBrowserMcp, MCP_SERVER_NAME, type McpConfigInput } from './playwrightMcp';
import { checkInit } from './startGate';

export class ClaudeDriftError extends JobError {
  constructor(readonly problems: string[]) {
    super(`Claude configuration drift: ${problems.join('; ')}. Update QA Workbench or check the Claude installation.`);
    this.name = 'ClaudeDriftError';
  }
}

export interface ClaudeRunInput {
  /** The discovered claude binary (ClaudeStatus). */
  binary: string;
  invocation: Omit<InvocationInput, 'settingsPath' | 'mcp'>;
  /** Browser jobs: everything buildBrowserMcp needs except platform and workspace. */
  browser?: Omit<McpConfigInput, 'platform' | 'workspace'> | null;
  /** jobEnv(...) */
  env: Record<string, string>;
  files: InvocationFiles;
  timeoutMs?: number;
}

export interface ClaudeRunOutcome {
  /** Null only when a usage limit stopped the run before init arrived. */
  init: Record<string, unknown> | null;
  result: ResultEvent | null;
  rateLimits: RateLimitEvent[];
  retries: ApiRetryEvent[];
  deniedTools: string[];
  /** Set when the run was stopped because a usage limit was reached. */
  limit: { resetsAt: number | null; rateLimitType: string | null } | null;
  exit: ExitInfo;
}

const BEFORE_INIT = new Set(['tool_use', 'text', 'tool_result', 'result']);

export async function runClaude(ctx: JobContext<unknown>, i: ClaudeRunInput): Promise<ClaudeRunOutcome> {
  const inv = i.invocation;
  const { files } = i;
  const mcp = i.browser ? buildBrowserMcp({ ...i.browser, platform: inv.platform, workspace: inv.workspace }) : null;
  const realWorkspace = await fsp.realpath(inv.workspace);
  const realSource = inv.sourceDir ? await fsp.realpath(inv.sourceDir) : null;
  try {
    const settingsPath = files.settingsPath(inv.jobId);
    const full: InvocationInput = { ...inv, settingsPath, mcp: mcp ? { configPath: files.mcpConfigPath(inv.jobId), allow: mcp.allow, deny: mcp.deny } : null };
    const settings = buildSettings(full);
    const args = buildArgs(full);
    await files.writeSettings(inv.jobId, settings);
    if (mcp) await files.writeMcpConfig(inv.jobId, mcp.config);

    let init: Record<string, unknown> | null = null;
    let drift: string[] | null = null;
    let result: ResultEvent | null = null;
    const rateLimits: RateLimitEvent[] = [];
    const retries: ApiRetryEvent[] = [];
    const denied: string[] = [];
    let limit: ClaudeRunOutcome['limit'] = null;
    let stopTree: (() => Promise<void>) | null = null;
    const fail = (problems: string[]) => {
      if (drift || limit) return;
      drift = problems;
      ctx.log(`[claude] stopped: configuration drift (${problems.join('; ')})`);
      void stopTree?.();
    };

    const exit = await runProcess(ctx, i.binary, args, {
      cwd: inv.workspace,
      env: i.env,
      stopSignals: ['SIGINT', 'SIGTERM'],
      graceMs: 10_000,
      timeoutMs: i.timeoutMs ?? TIMEOUTS.aiRoundMs,
      platform: inv.platform,
      onStart: (tree) => {
        stopTree = () => tree.stop();
        if (drift || limit) void tree.stop();
      },
      logLine: (_line, stream) => stream === 'stderr',
      onStdout: (line) => {
        if (drift || limit) return;
        for (const ev of parseStreamLine(line)) {
          const s = summarize(ev, { workspace: inv.workspace, platform: inv.platform });
          if (s) ctx.log(s);
          if (ev.kind === 'init') {
            if (init) return fail(['a second system/init event']);
            init = ev.init;
            const problems = checkInit(ev.init, {
              platform: inv.platform,
              workspace: [inv.workspace, realWorkspace],
              sourceDir: inv.sourceDir && realSource ? [inv.sourceDir, realSource] : null,
              mcp: mcp ? { server: MCP_SERVER_NAME, allow: mcp.allow } : null,
            });
            if (problems.length) return fail(problems);
          } else if (!init && BEFORE_INIT.has(ev.kind)) {
            return fail([`${ev.kind} before system/init`]);
          } else if (ev.kind === 'result') result = ev;
          else if (ev.kind === 'rate_limit') {
            rateLimits.push(ev);
            if (ev.status === 'rejected') {
              limit = { resetsAt: ev.resetsAt, rateLimitType: ev.rateLimitType };
              ctx.log('[claude] stopped: usage limit reached');
              void stopTree?.();
              return;
            }
          }
          else if (ev.kind === 'api_retry') retries.push(ev);
          else if (ev.kind === 'permission_denied') denied.push(ev.tool);
        }
      },
    });
    if (drift) throw new ClaudeDriftError(drift);
    if (ctx.signal.aborted) throw new JobError('cancelled');
    if (!init && !limit) throw new ClaudeDriftError([`Claude Code ended (exit code ${exit.code ?? exit.signal ?? 'unknown'}) without reporting its configuration`]);
    const r = result as ResultEvent | null;
    return { init, result: r, rateLimits, retries, deniedTools: [...new Set([...denied, ...(r?.deniedTools ?? [])])], limit, exit };
  } finally {
    await files.remove(inv.jobId);
  }
}
