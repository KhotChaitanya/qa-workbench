// Restricted Claude Code invocation for AI jobs (F2-01b, design §3.1, spike S-01).
// - argv: an array (never a shell string), in the order S-01 tested on Claude Code 2.1.348.
// - settings: generated per job in <userData>/claude/<jobId>.settings.json (0600). Allow: read the
//   workspace, edit only ./out/. Deny: only the sensitive places, never the workspace or a Knowledge
//   job's source folder (a deny beats any allow in Claude Code), which is checked before anything is
//   written. Writes outside the working directories are blocked by
//   permissions.blockWritesOutsideWorkingDirectories (key confirmed in the 2.1.348 binary).
// - env: the discovery allowlist (claudeEnv, which also switches off Claude Code's own usage and error
//   reports, UA-17) plus the user's proxy settings and the retry watchdog; the
//   runtime Node directory goes first on PATH (the MCP server needs it). No API keys, tokens or
//   test credentials.
// Permission rule paths: `//abs/path` is an absolute path, `~/` the home folder, `./` the working
// directory. Windows paths are written in Claude Code's POSIX form (C:\x -> //c/x) [inferred; confirm
// in the Windows run].
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { claudeEnv } from './claudeStatus';

export const TASK_PROMPT = 'Read ./TASK.md and follow it exactly.';
export const ALLOWED_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'] as const;
export const DENIED_TOOLS = ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'NotebookEdit'] as const;
export const MAX_TURNS_LIMIT = 200;
const MCP_TOOL_RE = /^mcp__[a-z0-9_-]+__[a-z0-9_]+$/;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Characters a permission rule reads as a pattern; a base path containing one is refused. */
const PATTERN_CHARS = /[*?[\]{}!#\\]/;

export class InvocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvocationError';
  }
}

export interface InvocationInput {
  platform: NodeJS.Platform;
  home: string;
  userData: string;
  dataRoot: string;
  /** Absolute workspace folder (.jobs/<jobId>), the agent's working directory. */
  workspace: string;
  jobId: string;
  maxTurns: number;
  /** `fallback` if --restricted is unavailable: --setting-sources "" instead (S-01: same confinement on macOS). */
  mode: 'restricted' | 'fallback';
  /** Knowledge jobs only: apps/<slug>/source, added read-only with --add-dir. */
  sourceDir?: string | null;
  settingsPath: string;
  /** Browser jobs only (F2-01c): MCP config file and the exact MCP tool allow and deny lists. */
  mcp?: { configPath: string; allow: string[]; deny: string[] } | null;
}

export interface ClaudeSettings {
  permissions: {
    allow: string[];
    deny: string[];
    disableBypassPermissionsMode: 'disable';
    blockWritesOutsideWorkingDirectories: true;
  };
}

/** Absolute path -> permission-rule form (`//Users/x`, Windows `//c/Users/x`). */
export function ruleAbs(p: string, platform: NodeJS.Platform): string {
  const win = platform === 'win32';
  const norm = win ? path.win32.normalize(p) : path.posix.normalize(p);
  if (win) {
    const m = /^([A-Za-z]):\\(.*)$/.exec(norm);
    if (!m) throw new InvocationError(`Not an absolute local path: ${p}`);
    const rest = (m[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    return `//${(m[1] ?? '').toLowerCase()}${rest ? `/${rest}` : ''}`;
  }
  if (!norm.startsWith('/')) throw new InvocationError(`Not an absolute path: ${p}`);
  return `/${norm.replace(/\/+$/, '')}`;
}

/** The same path as ruleAbs, for containment checks (lower case on Windows, where case does not matter). */
function key(p: string, platform: NodeJS.Platform): string {
  const r = ruleAbs(p, platform);
  return platform === 'win32' || platform === 'darwin' ? r.toLowerCase() : r;
}

function checkBase(label: string, p: string, platform: NodeJS.Platform): void {
  const r = ruleAbs(p, platform);
  if (PATTERN_CHARS.test(r.slice(2))) throw new InvocationError(`The ${label} path contains characters that permission rules read as patterns (* ? [ ] { } ! # \\): ${p}. Move it to a plain folder name.`);
}

export function buildSettings(i: InvocationInput): ClaudeSettings {
  const { platform } = i;
  checkBase('data folder', i.dataRoot, platform);
  checkBase('app data', i.userData, platform);
  checkBase('home', i.home, platform);
  checkBase('job workspace', i.workspace, platform);
  if (i.sourceDir) checkBase('source', i.sourceDir, platform);
  const ud = ruleAbs(i.userData, platform);
  const dr = ruleAbs(i.dataRoot, platform);
  const deniedReads = [
    `${ud}/secrets/**`,
    `${ud}/auth/**`,
    `${ud}/run-secrets/**`,
    `${ud}/claude/**`,
    `${dr}/apps/*/accounts.yaml`,
    `${dr}/apps/*/.approvals/**`,
    `${dr}/runs/**`,
    `${dr}/.jobs/*.json`,
    '~/.ssh/**',
    '~/.aws/**',
    '~/.config/**',
    '~/.claude/**',
    '~/.gitconfig',
    '~/.git-credentials',
    '**/.env*',
    '**/*.pem',
    '**/*.key',
  ];
  const deniedEdits = [`${dr}/apps/**`, `${ud}/**`, ...(i.sourceDir ? [`${ruleAbs(i.sourceDir, platform)}/**`] : [])];
  const mcpAllow = i.mcp?.allow ?? [];
  for (const t of [...mcpAllow, ...(i.mcp?.deny ?? [])]) if (!MCP_TOOL_RE.test(t)) throw new InvocationError(`Not an MCP tool name: ${t}`);
  const settings: ClaudeSettings = {
    permissions: {
      allow: ['Read(./**)', 'Edit(./out/**)', ...mcpAllow],
      deny: [...deniedReads.map((r) => `Read(${r})`), ...deniedEdits.map((r) => `Edit(${r})`)],
      disableBypassPermissionsMode: 'disable',
      blockWritesOutsideWorkingDirectories: true,
    },
  };
  assertBoundary(settings, i);
  return settings;
}

/**
 * No deny rule may cover the workspace or the source folder (or a folder above them): a deny beats any
 * allow, so the job could not read its own task. Checks the absolute and home-relative `/**` rules.
 */
export function assertBoundary(settings: ClaudeSettings, i: InvocationInput): void {
  const targets: [string, string][] = [['job workspace', key(i.workspace, i.platform)], ...(i.sourceDir ? [['source folder', key(i.sourceDir, i.platform)] as [string, string]] : [])];
  const home = key(i.home, i.platform);
  for (const rule of settings.permissions.deny) {
    const m = /^(Read|Edit)\((.*)\)$/.exec(rule);
    const pattern = m?.[2] ?? '';
    const kind = m?.[1];
    let base: string | null = null;
    if (pattern.startsWith('//') && pattern.endsWith('/**') && !PATTERN_CHARS.test(pattern.slice(2, -3))) base = pattern.slice(0, -3);
    else if (pattern.startsWith('~/') && pattern.endsWith('/**')) base = `${home}/${pattern.slice(2, -3)}`;
    if (!base) continue;
    const b = i.platform === 'win32' || i.platform === 'darwin' ? base.toLowerCase() : base;
    for (const [label, t] of targets) {
      if (kind === 'Edit' && label === 'source folder') continue; // the source folder is read-only by design
      if (t === b || t.startsWith(`${b}/`)) throw new InvocationError(`The ${label} is inside ${pattern.slice(0, -3)}, which AI jobs may not ${kind === 'Read' ? 'read' : 'change'}. Move the data folder elsewhere.`);
    }
  }
}

export function buildArgs(i: InvocationInput): string[] {
  if (!Number.isInteger(i.maxTurns) || i.maxTurns < 1 || i.maxTurns > MAX_TURNS_LIMIT) throw new InvocationError(`maxTurns must be 1-${MAX_TURNS_LIMIT}.`);
  if (!path.isAbsolute(i.settingsPath)) throw new InvocationError('The settings path must be absolute.');
  const deny = [...DENIED_TOOLS, ...(i.mcp?.deny ?? [])];
  for (const t of i.mcp?.deny ?? []) if (!MCP_TOOL_RE.test(t)) throw new InvocationError(`Not an MCP tool name: ${t}`);
  return [
    '-p',
    TASK_PROMPT,
    '--output-format',
    'stream-json',
    '--verbose',
    '--tools',
    ALLOWED_TOOLS.join(','),
    '--disallowedTools',
    ...deny,
    '--permission-mode',
    'dontAsk',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--max-turns',
    String(i.maxTurns),
    '--settings',
    i.settingsPath,
    '--strict-mcp-config',
    ...(i.mcp ? ['--mcp-config', i.mcp.configPath] : []),
    ...(i.sourceDir ? ['--add-dir', i.sourceDir] : []),
    ...(i.mode === 'restricted' ? ['--restricted'] : ['--setting-sources', '']),
  ];
}

const PROXY_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];

/** The job's environment: the discovery allowlist, the user's proxy settings, the retry watchdog. */
export function jobEnv(base: NodeJS.ProcessEnv, o: { platform: NodeJS.Platform; runtimeNodeDir?: string | null }): Record<string, string> {
  const env = claudeEnv(base, o.platform);
  for (const k of PROXY_VARS) {
    const v = o.platform === 'win32' ? Object.entries(base).find(([x]) => x.toLowerCase() === k.toLowerCase())?.[1] : base[k];
    if (v && !(o.platform === 'win32' && Object.keys(env).some((x) => x.toLowerCase() === k.toLowerCase()))) env[k] = v;
  }
  env['CLAUDE_CODE_RETRY_WATCHDOG'] = '1';
  // F2-02a: S-01's fallback-mode init reported an auto-memory folder under ~/.claude/projects, and no
  // CLAUDE.md is wanted in any job (TASK.md is the only instruction). Both names are in the 2.1.348
  // binary; their effect is confirmed by the start gate (memory_paths) on a real run [inferred until then].
  env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '1';
  env['CLAUDE_CODE_DISABLE_CLAUDE_MDS'] = '1';
  if (o.runtimeNodeDir) {
    const pathKey = o.platform === 'win32' ? 'Path' : 'PATH';
    const sep = o.platform === 'win32' ? ';' : ':';
    env[pathKey] = env[pathKey] ? `${o.runtimeNodeDir}${sep}${env[pathKey]}` : o.runtimeNodeDir;
  }
  return env;
}

/** <userData>/claude/: per-job settings (and, F2-01c, MCP config) files, owner-only. */
export class InvocationFiles {
  readonly dir: string;
  constructor(userData: string) {
    this.dir = path.join(userData, 'claude');
  }

  settingsPath(jobId: string): string {
    if (!JOB_ID_RE.test(jobId)) throw new InvocationError('invalid job id');
    return path.join(this.dir, `${jobId}.settings.json`);
  }

  mcpConfigPath(jobId: string): string {
    if (!JOB_ID_RE.test(jobId)) throw new InvocationError('invalid job id');
    return path.join(this.dir, `${jobId}.mcp.json`);
  }

  /** Writes the settings file (0600, folder 0700) atomically; returns its path. */
  async writeSettings(jobId: string, settings: ClaudeSettings): Promise<string> {
    return this.writeJson(this.settingsPath(jobId), settings);
  }

  /** Writes the browser job's MCP config (F2-01c) the same way; returns its path. */
  async writeMcpConfig(jobId: string, config: object): Promise<string> {
    return this.writeJson(this.mcpConfigPath(jobId), config);
  }

  private async writeJson(file: string, data: object): Promise<string> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fsp.chmod(this.dir, 0o700).catch(() => undefined);
    const st = await fsp.lstat(this.dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new InvocationError(`${this.dir} is not a folder`);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await fsp.rename(tmp, file);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
    return file;
  }

  /** Deletes a job's files (settings, MCP config) when the job ends. */
  async remove(jobId: string): Promise<void> {
    if (!JOB_ID_RE.test(jobId)) throw new InvocationError('invalid job id');
    for (const f of await fsp.readdir(this.dir).catch(() => [] as string[])) {
      if (f.startsWith(`${jobId}.`)) await fsp.rm(path.join(this.dir, f), { force: true });
    }
  }

  /** At startup no job runs: every leftover file is removed. */
  async sweep(): Promise<number> {
    const files = await fsp.readdir(this.dir).catch(() => [] as string[]);
    for (const f of files) await fsp.rm(path.join(this.dir, f), { force: true, recursive: true });
    return files.length;
  }
}
