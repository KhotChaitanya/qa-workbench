// AI status (F1-06a; design §3.1 "Binary discovery", failure mode 8, BR-08; S-01 findings f, h, j and 3).
// - Finds the Claude Code binary: the path chosen in Settings, else known install locations, else the
//   binary bundled with an IDE extension (newest version), else PATH. S-01: on a typical machine `claude`
//   is not on PATH.
// - Version: below CLAUDE_MIN, AI is refused; above CLAUDE_MAX_TESTED, a warning only (Claude Code updates
//   itself often; the start gate of each job is the real check, F2).
// - Sign-in: `claude auth status --json` (exit 0 signed in, 1 signed out; no prompt, no quota). Its output
//   holds the account's email and organisation: only `loggedIn` and `authMethod` are read, nothing of it is
//   logged, stored or returned.
// - Personal instructions (G-16): S-01 showed that restricted jobs do not load ~/.claude/CLAUDE.md on
//   macOS. Elsewhere this is not verified yet, so if the file exists the user must accept it in Settings
//   ("Your personal Claude instructions apply to QA Workbench jobs") or AI jobs are refused.
// - Settings of this machine live in userData/ai.json (never synced).
import { execFile } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FileStore } from '../fileStore';
import type { DataOf } from '../schemas';

export const CLAUDE_MIN = '2.1.348';
export const CLAUDE_MAX_TESTED = '2.1.348';
const AI_FILE = 'ai.json';
const VERSION_TIMEOUT_MS = 15_000;
const AUTH_TIMEOUT_MS = 20_000;
/** Platforms where S-01 verified that ~/.claude/CLAUDE.md is not loaded by restricted jobs. */
const PERSONAL_EXCLUSION_VERIFIED: readonly NodeJS.Platform[] = ['darwin'];

export type BinarySource = 'settings' | 'install' | 'ide' | 'path';
export type Version = [number, number, number];

export interface ClaudeStatusView {
  checkedAt: string;
  binary: { path: string; source: BinarySource } | null;
  /** Problem with the binary chosen in Settings (it is then not replaced by discovery). */
  binaryProblem: string | null;
  version: string | null;
  versionState: 'ok' | 'too-old' | 'newer-than-tested' | 'unknown';
  auth: 'signed-in' | 'signed-out' | 'unknown';
  authMethod: string | null;
  personal: { exists: boolean; exclusionVerified: boolean; accepted: boolean };
  /** True when AI jobs may start; otherwise `blockers` says why (in order of what to fix first). */
  available: boolean;
  blockers: string[];
  warnings: string[];
  min: string;
  maxTested: string;
}

export function parseVersion(text: string): Version | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  return 0;
}

/** Reads only `loggedIn` and `authMethod` from `claude auth status --json`; everything else is dropped. */
export function parseAuthStatus(code: number | null, stdout: string): { auth: ClaudeStatusView['auth']; authMethod: string | null } {
  let loggedIn: unknown;
  let method: unknown;
  try {
    const j = JSON.parse(stdout) as Record<string, unknown>;
    loggedIn = j['loggedIn'];
    method = j['authMethod'];
  } catch {
    /* not JSON */
  }
  const authMethod = typeof method === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(method) ? method : null;
  if (code === 0 && loggedIn === true) return { auth: 'signed-in', authMethod };
  if (code === 1 || loggedIn === false) return { auth: 'signed-out', authMethod: null };
  return { auth: 'unknown', authMethod: null };
}

/**
 * Claude Code's own reporting, off in every run the app starts (UA-17). By default the CLI sends usage
 * metrics and, for some sign-ins, error reports to third-party logging services (Datadog), and has a
 * feedback command and survey; DISABLE_TELEMETRY also stops feature-flag fetches. Source:
 * code.claude.com/docs/en/data-usage, env-vars and network-config (read 30 Dec 2026). Not
 * CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: it would also stop the CLI's auto-updates.
 */
export const CLAUDE_REPORTING_OFF = {
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_FEEDBACK_COMMAND: '1',
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
} as const;

/**
 * Environment for the CLI: what it needs to find its config and sign-in, nothing of the app's (S-01 finding i),
 * plus CLAUDE_REPORTING_OFF. Used by the status checks and, through jobEnv, by every AI job.
 */
export function claudeEnv(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const win = platform === 'win32';
  const keep = win
    ? ['Path', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT']
    : ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG'];
  const env: Record<string, string> = {};
  for (const k of keep) {
    const v = win ? Object.entries(base).find(([x]) => x.toLowerCase() === k.toLowerCase())?.[1] : base[k];
    if (v) env[k] = v; // Windows names are matched without case; one entry each
  }
  // Fixed values: the user's own settings of these names are not copied (not on the allowlist above).
  return { ...env, ...CLAUDE_REPORTING_OFF };
}

export interface DiscoveryEnv {
  platform: NodeJS.Platform;
  home: string;
  pathEnv: string;
  /** A regular file that may be run (follows links, as ~/.local/bin/claude usually is one). */
  isRunnable: (file: string) => Promise<boolean>;
  listDir: (dir: string) => Promise<string[]>;
}

const IDE_DIRS = ['.vscode', '.vscode-insiders', '.cursor', '.windsurf', '.antigravity-ide', '.antigravity', '.vscodium'];
const IDE_EXT_RE = /^anthropic\.claude-code-(\d+\.\d+\.\d+)(-[A-Za-z0-9_-]+)?$/;

/** The binary found without a Settings choice, in design order: install locations, IDE extension (newest), PATH. */
export async function discoverClaude(e: DiscoveryEnv): Promise<{ path: string; source: BinarySource } | null> {
  const win = e.platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const exe = win ? 'claude.exe' : 'claude';
  const install = win
    ? [p.join(e.home, '.local', 'bin', exe), p.join(e.home, '.claude', 'local', exe)]
    : [p.join(e.home, '.local', 'bin', exe), p.join(e.home, '.claude', 'local', exe), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', p.join(e.home, '.npm-global', 'bin', exe)];
  for (const f of install) if (await e.isRunnable(f)) return { path: f, source: 'install' };

  const ide: { file: string; v: Version }[] = [];
  for (const d of IDE_DIRS) {
    const extDir = p.join(e.home, d, 'extensions');
    for (const name of await e.listDir(extDir).catch(() => [] as string[])) {
      const m = IDE_EXT_RE.exec(name);
      const v = m ? parseVersion(m[1] as string) : null;
      if (!v) continue;
      const file = p.join(extDir, name, 'resources', 'native-binary', exe);
      if (await e.isRunnable(file)) ide.push({ file, v });
    }
  }
  ide.sort((a, b) => compareVersions(b.v, a.v) || a.file.localeCompare(b.file));
  if (ide[0]) return { path: ide[0].file, source: 'ide' };

  for (const dir of e.pathEnv.split(win ? ';' : ':').filter((x) => x && p.isAbsolute(x))) {
    const f = p.join(dir, exe);
    if (await e.isRunnable(f)) return { path: f, source: 'path' };
  }
  return null;
}

export async function isRunnable(file: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    const st = await nodeFs.stat(file);
    return st.isFile() && (platform === 'win32' ? /\.exe$/i.test(file) : (st.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

export interface Exec {
  code: number | null;
  stdout: string;
}
export type ExecFn = (file: string, args: string[], o: { env: Record<string, string>; timeoutMs: number }) => Promise<Exec>;

/** Runs a program without a shell, stdin closed, output kept in memory only (never logged). */
export const execCapture: ExecFn = (file, args, o) =>
  new Promise((resolve) => {
    const child = execFile(file, args, { env: o.env, timeout: o.timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      // A non-zero exit gives err.code as a number; a start failure ("ENOENT") or a timeout gives no exit code.
      const c = (err as { code?: unknown } | null)?.code;
      const code = !err ? 0 : typeof c === 'number' ? c : null;
      resolve({ code, stdout: String(stdout ?? '') });
    });
    child.stdin?.end();
  });

export interface ClaudeStatusOptions {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  discovery?: Partial<DiscoveryEnv>;
  now?: () => Date;
}

export class ClaudeStatus {
  private last: ClaudeStatusView | null = null;
  private running: Promise<ClaudeStatusView> | null = null;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    /** FileStore on userData. */
    private readonly userStore: FileStore,
    private readonly o: ClaudeStatusOptions = {},
  ) {}

  private get platform(): NodeJS.Platform {
    return this.o.platform ?? process.platform;
  }

  /** The last result, or a fresh check (refresh, or none yet). Concurrent checks share one run. */
  async status(refresh = false): Promise<ClaudeStatusView> {
    if (this.last && !refresh) return this.last;
    this.running ??= this.check().finally(() => {
      this.running = null;
    });
    this.last = await this.running;
    return this.last;
  }

  /** Uses this binary from now on (an absolute path from the system file dialog), or null for automatic detection. */
  async setBinary(file: string | null): Promise<ClaudeStatusView> {
    if (file !== null) {
      if (!path.isAbsolute(file)) throw new Error('The Claude path must be absolute.');
      if (!(await isRunnable(file, this.platform))) throw new Error(this.platform === 'win32' ? 'Choose claude.exe.' : 'That file cannot be run. Choose the claude program.');
    }
    await this.update((c) => {
      const next = { ...c };
      if (file) next.claudePath = file;
      else delete next.claudePath;
      return next;
    });
    return this.status(true);
  }

  /** Records whether the user accepts that their personal Claude instructions apply to jobs (G-16). */
  async setPersonalAccepted(accepted: boolean): Promise<ClaudeStatusView> {
    await this.update((c) => ({ ...c, personalInstructionsAccepted: accepted }));
    return this.status(true);
  }

  private async config(): Promise<DataOf<'aiConfig'>> {
    try {
      return await this.userStore.readData('aiConfig', AI_FILE);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1 };
      throw e;
    }
  }

  private update(f: (c: DataOf<'aiConfig'>) => DataOf<'aiConfig'>): Promise<void> {
    const task = this.writes.then(async () => {
      await this.userStore.writeData('aiConfig', AI_FILE, f(await this.config()));
    });
    this.writes = task.catch(() => undefined);
    return task;
  }

  private async check(): Promise<ClaudeStatusView> {
    const platform = this.platform;
    const home = this.o.home ?? os.homedir();
    const env = claudeEnv(this.o.env ?? process.env, platform);
    const exec = this.o.exec ?? execCapture;
    let cfg: DataOf<'aiConfig'>;
    const blockers: string[] = [];
    const warnings: string[] = [];
    try {
      cfg = await this.config();
    } catch (e) {
      cfg = { schemaVersion: 1 };
      blockers.push(`AI settings (${AI_FILE}) cannot be read: ${(e as Error).message}. Choose the Claude program again to rewrite them.`);
    }

    let binary: ClaudeStatusView['binary'] = null;
    let binaryProblem: string | null = null;
    if (cfg.claudePath) {
      if (await isRunnable(cfg.claudePath, platform)) binary = { path: cfg.claudePath, source: 'settings' };
      else binaryProblem = `The Claude program chosen in Settings is missing or cannot be run: ${cfg.claudePath}. Choose it again, or use automatic detection.`;
    } else {
      binary = await discoverClaude({
        platform,
        home,
        pathEnv: env.PATH ?? env.Path ?? '',
        isRunnable: (f) => isRunnable(f, platform),
        listDir: (d) => nodeFs.readdir(d),
        ...this.o.discovery,
      });
    }

    let version: string | null = null;
    let versionState: ClaudeStatusView['versionState'] = 'unknown';
    let auth: ClaudeStatusView['auth'] = 'unknown';
    let authMethod: string | null = null;
    if (binary) {
      const v = await exec(binary.path, ['--version'], { env, timeoutMs: VERSION_TIMEOUT_MS });
      const parsed = v.code === 0 ? parseVersion(v.stdout) : null;
      if (parsed) {
        version = parsed.join('.');
        const min = parseVersion(CLAUDE_MIN) as Version;
        const max = parseVersion(CLAUDE_MAX_TESTED) as Version;
        versionState = compareVersions(parsed, min) < 0 ? 'too-old' : compareVersions(parsed, max) > 0 ? 'newer-than-tested' : 'ok';
      }
      const a = await exec(binary.path, ['auth', 'status', '--json'], { env, timeoutMs: AUTH_TIMEOUT_MS });
      ({ auth, authMethod } = parseAuthStatus(a.code, a.stdout));
    }

    const personalFile = path.join(home, '.claude', 'CLAUDE.md');
    const personal = {
      exists: await nodeFs.stat(personalFile).then((s) => s.isFile(), () => false),
      exclusionVerified: PERSONAL_EXCLUSION_VERIFIED.includes(platform),
      accepted: cfg.personalInstructionsAccepted === true,
    };

    if (binaryProblem) blockers.push(binaryProblem);
    else if (!binary) blockers.push('Claude Code was not found. Install Claude Code, or choose the claude program in Settings.');
    else {
      if (versionState === 'unknown') blockers.push('The Claude Code version could not be read. Check the chosen program, then check again.');
      if (versionState === 'too-old') blockers.push(`Claude Code ${version} is older than ${CLAUDE_MIN}, the oldest version QA Workbench supports. Update Claude Code.`);
      if (versionState === 'newer-than-tested') warnings.push(`Claude Code ${version} is newer than ${CLAUDE_MAX_TESTED}, the newest version tested. AI jobs still run; each job checks the CLI before it starts.`);
      if (auth === 'signed-out') blockers.push('Claude Code is not signed in. Run `claude` in a terminal and sign in, then check again.');
      if (auth === 'unknown') blockers.push('The Claude Code sign-in state could not be read. Check again; if it persists, run `claude auth status` in a terminal.');
    }
    if (personal.exists && !personal.exclusionVerified && !personal.accepted) {
      blockers.push('Your personal Claude instructions (~/.claude/CLAUDE.md) may apply to QA Workbench jobs on this system. Accept this below, or AI jobs stay off.');
    }
    return {
      checkedAt: (this.o.now?.() ?? new Date()).toISOString(),
      binary,
      binaryProblem,
      version,
      versionState,
      auth,
      authMethod,
      personal,
      available: blockers.length === 0,
      blockers,
      warnings,
      min: CLAUDE_MIN,
      maxTested: CLAUDE_MAX_TESTED,
    };
  }
}
