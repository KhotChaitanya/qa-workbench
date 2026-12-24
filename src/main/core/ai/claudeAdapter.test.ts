import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JobContext } from '../jobs/jobRunner';
import { initEvent, resultEvent } from './__fixtures__/claudeInit';
import { ClaudeDriftError, runClaude, type ClaudeRunInput } from './claudeAdapter';
import { InvocationFiles } from './claudeInvocation';
import { BROWSER_TOOL_ALLOW, claudeToolName } from './playwrightMcp';

// A stand-in claude: records argv, cwd, env and the files named by --settings/--mcp-config, then
// prints the lines of $FAKE_STREAM. "HANG" waits for a signal (recorded) instead of a line.
const FAKE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const at = (f) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : null);
const read = (p) => (p ? fs.readFileSync(p, 'utf8') : null);
fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ args, cwd: process.cwd(), env: process.env, settings: read(at('--settings')), mcp: read(at('--mcp-config')) }));
const lines = JSON.parse(fs.readFileSync(process.env.FAKE_STREAM, 'utf8'));
for (const l of lines) {
  if (l === 'HANG') {
    process.on('SIGINT', () => { fs.writeFileSync(process.env.FAKE_OUT + '.sig', 'SIGINT'); process.exit(130); });
    setInterval(() => {}, 1000);
    break;
  }
  process.stdout.write((typeof l === 'string' ? l : JSON.stringify(l)) + '\\n');
}
if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR + '\\n');
`;

describe.skipIf(process.platform === 'win32')('runClaude', () => {
  let dir: string;
  let ws: string;
  let ud: string;
  let bin: string;
  let logs: string[];
  let abort: AbortController;

  const ctx = (): JobContext<unknown> => ({
    jobId: 'job1',
    project: 'demo',
    params: {},
    signal: abort.signal,
    log: (l) => logs.push(l),
    progress: () => undefined,
    askUser: () => Promise.reject(new Error('no')),
    mask: () => undefined,
    trackProcess: async () => async () => undefined,
  });

  const input = async (stream: unknown[], o: Partial<ClaudeRunInput> = {}, extraEnv: Record<string, string> = {}): Promise<ClaudeRunInput> => {
    await fs.writeFile(path.join(dir, 'stream.json'), JSON.stringify(stream));
    return {
      binary: bin,
      invocation: { platform: process.platform, home: path.join(dir, 'home'), userData: ud, dataRoot: path.join(dir, 'QA-Workbench'), workspace: ws, jobId: 'job1', maxTurns: 30, mode: 'restricted' },
      env: { PATH: '/usr/bin:/bin', FAKE_OUT: path.join(dir, 'out.json'), FAKE_STREAM: path.join(dir, 'stream.json'), ...extraEnv },
      files: new InvocationFiles(ud),
      ...o,
    };
  };
  const seen = async () => JSON.parse(await fs.readFile(path.join(dir, 'out.json'), 'utf8')) as { args: string[]; cwd: string; env: Record<string, string>; settings: string | null; mcp: string | null };

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-adapter-')));
    ws = path.join(dir, 'QA-Workbench', '.jobs', 'job1');
    ud = path.join(dir, 'userData');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(path.join(dir, 'home'));
    bin = path.join(dir, 'claude');
    await fs.writeFile(bin, `#!${process.execPath}\n${FAKE}`, { mode: 0o755 });
    logs = [];
    abort = new AbortController();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('runs the CLI in the workspace with the built argv and files, logs summaries only, removes the files', async () => {
    const stream = [
      initEvent(ws),
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1797846000, rateLimitType: 'five_hour' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'The password is Secret#1' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${ws}/TASK.md` } }] } },
      { type: 'system', subtype: 'permission_denied', tool_name: 'Read' },
      resultEvent({ permission_denials: [{ tool_name: 'Glob' }], result: 'Secret#1 again' }),
    ];
    const out = await runClaude(ctx(), await input(stream, {}, { FAKE_STDERR: 'a warning' }));
    const s = await seen();
    expect(s.cwd).toBe(ws);
    expect(s.args.slice(0, 2)).toEqual(['-p', 'Read ./TASK.md and follow it exactly.']);
    expect(s.args).toContain('--restricted');
    expect(s.args[s.args.indexOf('--settings') + 1]).toBe(path.join(ud, 'claude', 'job1.settings.json'));
    expect(JSON.parse(s.settings!).permissions.allow).toEqual(['Read(./**)', 'Edit(./out/**)']);
    expect(s.args).not.toContain('--mcp-config');
    expect(s.env.FAKE_OUT).toBeDefined();
    expect(out.init?.claude_code_version).toBe('2.1.348');
    expect(out.limit).toBeNull();
    expect(out.result).toMatchObject({ subtype: 'success', isError: false, numTurns: 5 });
    expect(out.rateLimits).toEqual([{ kind: 'rate_limit', status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1797846000 }]);
    expect(out.deniedTools.sort()).toEqual(['Glob', 'Read']);
    expect(out.exit.code).toBe(0);
    expect(logs).toEqual([
      '[claude] started: Claude Code 2.1.348, 5 tools, MCP: none',
      '[claude] Read TASK.md',
      "[claude] refused by the job's permissions: Read",
      '[claude] finished: success, 5 turns, 15.8 s',
      '[stderr] a warning',
    ]);
    expect(logs.join('\n')).not.toContain('Secret#1');
    expect(await fs.readdir(path.join(ud, 'claude'))).toEqual([]);
  });

  it('browser job: writes the MCP config and checks init against the MCP allowlist', async () => {
    const allow = BROWSER_TOOL_ALLOW.map(claudeToolName);
    const init = initEvent(ws, { tools: ['Read', ...allow], mcp_servers: [{ name: 'playwright', status: 'connected' }] });
    const browser = { node: '/rt/node', gateScript: '/rt/mcp-gate.cjs', pwDir: '/rt/pw', proxyPort: 4000, storageState: null, env: { PATH: '/rt' } };
    const out = await runClaude(ctx(), await input([init, resultEvent()], { browser }));
    const s = await seen();
    expect(s.args[s.args.indexOf('--mcp-config') + 1]).toBe(path.join(ud, 'claude', 'job1.mcp.json'));
    expect(JSON.parse(s.mcp!).mcpServers.playwright.args).toContain('--no-webmcp');
    expect(JSON.parse(s.settings!).permissions.allow).toEqual(['Read(./**)', 'Edit(./out/**)', ...allow]);
    expect(s.args).toContain('mcp__playwright__browser_run_code_unsafe');
    expect(out.result?.isError).toBe(false);
    expect(await fs.readdir(path.join(ud, 'claude'))).toEqual([]);
  });

  it('drift on init stops the CLI at once (SIGINT) and fails the job; nothing after init is used', async () => {
    const t0 = Date.now();
    const err = await runClaude(ctx(), await input([initEvent(ws, { tools: ['Read', 'Bash'] }), 'HANG'])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeDriftError);
    expect((err as ClaudeDriftError).problems).toEqual(['unexpected tool Bash']);
    expect((err as Error).message).toMatch(/^Claude configuration drift: unexpected tool Bash\./);
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(await fs.readFile(path.join(dir, 'out.json.sig'), 'utf8')).toBe('SIGINT');
    expect(logs).toContain('[claude] stopped: configuration drift (unexpected tool Bash)');
    expect(await fs.readdir(path.join(ud, 'claude'))).toEqual([]);
  });

  it('accepts init reporting the real path of a workspace reached through a link; another folder is drift', async () => {
    const link = path.join(dir, 'link');
    await fs.symlink(path.join(dir, 'QA-Workbench'), link);
    const i = await input([initEvent(ws), resultEvent()]);
    i.invocation = { ...i.invocation, workspace: path.join(link, '.jobs', 'job1'), dataRoot: link };
    expect((await runClaude(ctx(), i)).result?.isError).toBe(false);
    const viaLink = await input([initEvent(path.join(link, '.jobs', 'job1')), resultEvent()]);
    viaLink.invocation = i.invocation;
    expect((await runClaude(ctx(), viaLink)).result?.isError).toBe(false);
    const err = await runClaude(ctx(), await input([initEvent(path.join(dir, 'home')), 'HANG'])).catch((e: unknown) => e);
    expect((err as ClaudeDriftError).problems).toEqual(['the working folder is not the job workspace']);
  });

  it('a used-up usage window stops the CLI at once and is returned as a limit, not an error', async () => {
    const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1797846000, rateLimitType: 'five_hour' } };
    const out = await runClaude(ctx(), await input([initEvent(ws), { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour' } }, rejected, 'HANG']));
    expect(out.limit).toEqual({ resetsAt: 1797846000, rateLimitType: 'five_hour' });
    expect(out.result).toBeNull();
    expect(out.rateLimits.map((r) => r.status)).toEqual(['allowed_warning', 'rejected']);
    expect(await fs.readFile(path.join(dir, 'out.json.sig'), 'utf8')).toBe('SIGINT');
    expect(logs).toContain('[claude] stopped: usage limit reached');
    expect(logs).toContain('[claude] rate limit: allowed_warning (five_hour)');
  });

  it('a limit before init is still a limit; nothing after it is used', async () => {
    const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: null } };
    const out = await runClaude(ctx(), await input([rejected, initEvent(ws, { tools: ['Bash'] }), resultEvent()]));
    expect(out).toMatchObject({ init: null, result: null, limit: { resetsAt: null, rateLimitType: null } });
  });

  it('a tool call before init is drift', async () => {
    const err = await runClaude(ctx(), await input([{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] } }, 'HANG'])).catch((e: unknown) => e);
    expect((err as ClaudeDriftError).problems).toEqual(['tool_use before system/init']);
  });

  it('events after drift are ignored', async () => {
    const err = await runClaude(ctx(), await input([initEvent(ws, { permissionMode: 'default' }), resultEvent(), initEvent(ws)])).catch((e: unknown) => e);
    expect((err as ClaudeDriftError).problems).toEqual(['permission mode is default, expected dontAsk']);
    expect(logs.filter((l) => l.startsWith('[claude] finished'))).toEqual([]);
  });

  it('a second init is drift', async () => {
    const err = await runClaude(ctx(), await input([initEvent(ws), initEvent(ws)])).catch((e: unknown) => e);
    expect((err as ClaudeDriftError).problems).toEqual(['a second system/init event']);
  });

  it('no init at all fails closed', async () => {
    const err = await runClaude(ctx(), await input(['not json', { type: 'system', subtype: 'thinking_tokens' }])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeDriftError);
    expect((err as Error).message).toContain('ended (exit code 0) without reporting its configuration');
    expect(logs).toContain('[claude] unreadable stream line (8 characters)');
  });

  it('cancel stops the CLI and reports cancelled, files removed', async () => {
    const p = runClaude(ctx(), await input([initEvent(ws), 'HANG']));
    for (let i = 0; i < 100 && !logs.length; i++) await new Promise((r) => setTimeout(r, 50));
    abort.abort();
    await expect(p).rejects.toThrow(/^cancelled$/);
    expect(await fs.readdir(path.join(ud, 'claude'))).toEqual([]);
  });

  it('a timeout fails the job', async () => {
    await expect(runClaude(ctx(), await input([initEvent(ws), 'HANG'], { timeoutMs: 300 }))).rejects.toThrow(/timed out/);
  });

  it('a settings problem stops before anything is spawned or written', async () => {
    const i = await input([initEvent(ws)]);
    i.invocation = { ...i.invocation, maxTurns: 0 };
    await expect(runClaude(ctx(), i)).rejects.toThrow(/maxTurns/);
    await expect(fs.access(path.join(dir, 'out.json'))).rejects.toThrow();
    expect(await fs.readdir(path.join(ud, 'claude')).catch(() => [])).toEqual([]);
  });
});
