import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { claudeEnv, ClaudeStatus, compareVersions, discoverClaude, execCapture, parseAuthStatus, parseVersion, type ExecFn } from './claudeStatus';

const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiKeySource: 'none', email: 'someone@example.test', orgName: 'Secret Org' });

let tmp: string;
let home: string;
let userData: string;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-ai-')));
  home = path.join(tmp, 'home');
  userData = path.join(tmp, 'userData');
  await fs.mkdir(home);
  await fs.mkdir(userData);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function program(rel: string, mode = 0o755): Promise<string> {
  const f = path.join(home, rel);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, '#!/bin/sh\n');
  await fs.chmod(f, mode);
  return f;
}

/** A fake CLI: answers --version and auth status; records every call. */
function fakeCli(o: { version?: string | null; auth?: { code: number | null; stdout: string } } = {}) {
  const calls: { file: string; args: string[]; env: Record<string, string> }[] = [];
  const exec: ExecFn = async (file, args, x) => {
    calls.push({ file, args, env: x.env });
    if (args[0] === '--version') return o.version === null ? { code: 1, stdout: '' } : { code: 0, stdout: `${o.version ?? '2.1.348'} (Claude Code)\n` };
    return o.auth ?? { code: 0, stdout: SIGNED_IN };
  };
  return { exec, calls };
}

function svc(exec: ExecFn, platform: NodeJS.Platform = 'darwin', extra: Partial<ConstructorParameters<typeof ClaudeStatus>[1]> = {}) {
  return new ClaudeStatus(new FileStore(userData), { platform, home, env: { PATH: '/usr/bin:/bin', HOME: home, SECRET_TOKEN: 'x', ANTHROPIC_API_KEY: 'k' }, exec, now: () => new Date('2026-12-23T10:00:00Z'), ...extra });
}

describe('parsing', () => {
  it('versions', () => {
    expect(parseVersion('2.1.348 (Claude Code)')).toEqual([2, 1, 348]);
    expect(parseVersion('nonsense')).toBeNull();
    expect(compareVersions([2, 1, 348], [2, 1, 39])).toBeGreaterThan(0);
    expect(compareVersions([2, 1, 348], [2, 1, 348])).toBe(0);
    expect(compareVersions([1, 9, 999], [2, 0, 0])).toBeLessThan(0);
  });
  it('auth status keeps only loggedIn and authMethod; account details never come out', () => {
    const r = parseAuthStatus(0, SIGNED_IN);
    expect(r).toEqual({ auth: 'signed-in', authMethod: 'claude.ai' });
    expect(JSON.stringify(r)).not.toMatch(/someone|Secret Org/);
    expect(parseAuthStatus(1, JSON.stringify({ loggedIn: false }))).toEqual({ auth: 'signed-out', authMethod: null });
    expect(parseAuthStatus(1, '')).toEqual({ auth: 'signed-out', authMethod: null });
    expect(parseAuthStatus(1, SIGNED_IN)).toEqual({ auth: 'signed-out', authMethod: null }); // the exit code wins: fail closed
    expect(parseAuthStatus(0, 'not json')).toEqual({ auth: 'unknown', authMethod: null });
    expect(parseAuthStatus(null, '')).toEqual({ auth: 'unknown', authMethod: null });
    expect(parseAuthStatus(0, JSON.stringify({ loggedIn: true, authMethod: 'evil <script>' }))).toEqual({ auth: 'signed-in', authMethod: null });
  });
  it('the CLI environment keeps only what it needs (no app secrets, no API key), with Claude Code\'s own reporting off (UA-17)', () => {
    expect(claudeEnv({ PATH: '/bin', HOME: '/h', USER: 'u', TMPDIR: '/t', LANG: 'C', SECRET_TOKEN: 's', ANTHROPIC_API_KEY: 'k', NODE_OPTIONS: '--x', DISABLE_TELEMETRY: '' }, 'darwin')).toEqual({ PATH: '/bin', HOME: '/h', USER: 'u', TMPDIR: '/t', LANG: 'C', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' });
    const w = claudeEnv({ path: 'C:\\bin', userprofile: 'C:\\Users\\u', SECRET_TOKEN: 's', disable_error_reporting: '0' }, 'win32');
    expect(w).toEqual({ Path: 'C:\\bin', USERPROFILE: 'C:\\Users\\u', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' });
  });
});

describe('discovery (S-01 finding 3)', () => {
  const env = (extra: Partial<Parameters<typeof discoverClaude>[0]> = {}) => ({
    platform: 'darwin' as const,
    home,
    pathEnv: '',
    isRunnable: async (f: string) => fs.stat(f).then((s) => s.isFile() && (s.mode & 0o111) !== 0, () => false),
    listDir: (d: string) => fs.readdir(d),
    ...extra,
  });

  it('IDE extension: the newest version wins; other folders and non-programs are ignored', async () => {
    await program('.vscode/extensions/anthropic.claude-code-2.1.348-darwin-arm64/resources/native-binary/claude');
    const newest = await program('.antigravity-ide/extensions/anthropic.claude-code-2.1.400-darwin-arm64/resources/native-binary/claude');
    await program('.cursor/extensions/anthropic.claude-code-2.1.39/resources/native-binary/claude');
    await program('.cursor/extensions/anthropic.claude-code-9.9.9/resources/native-binary/claude', 0o644); // not executable
    await program('.vscode/extensions/someone.claude-code-99.0.0/resources/native-binary/claude');
    expect(await discoverClaude(env())).toEqual({ path: newest, source: 'ide' });
  });

  it('an install location comes before the IDE extension; PATH comes last; relative PATH entries are ignored', async () => {
    await program('.vscode/extensions/anthropic.claude-code-2.1.348/resources/native-binary/claude');
    const local = await program('.local/bin/claude');
    expect(await discoverClaude(env())).toEqual({ path: local, source: 'install' });
    await fs.rm(path.join(home, '.local'), { recursive: true });
    await fs.rm(path.join(home, '.vscode'), { recursive: true });
    const onPath = await program('tools/claude');
    await program('rel/claude');
    expect(await discoverClaude(env({ pathEnv: `rel:${path.join(home, 'tools')}` }))).toEqual({ path: onPath, source: 'path' });
    expect(await discoverClaude(env({ pathEnv: 'rel', isRunnable: async (f) => f === 'rel/claude' }))).toBeNull(); // never relative to the app's working folder
  });

  it('Windows: claude.exe, ; separated PATH', async () => {
    const seen: string[] = [];
    const r = await discoverClaude({
      platform: 'win32',
      home: 'C:\\Users\\u',
      pathEnv: 'C:\\Tools;relative',
      isRunnable: async (f) => {
        seen.push(f);
        return f === 'C:\\Tools\\claude.exe';
      },
      listDir: async (d) => (d === 'C:\\Users\\u\\.vscode\\extensions' ? ['anthropic.claude-code-2.1.348-win32-x64'] : []),
    });
    expect(r).toEqual({ path: 'C:\\Tools\\claude.exe', source: 'path' });
    expect(seen).toContain('C:\\Users\\u\\.local\\bin\\claude.exe');
    expect(seen).toContain('C:\\Users\\u\\.vscode\\extensions\\anthropic.claude-code-2.1.348-win32-x64\\resources\\native-binary\\claude.exe');
  });
});

describe('ClaudeStatus', () => {
  it('ready: found, supported version, signed in; the CLI gets the reduced environment; nothing personal in the result', async () => {
    const bin = await program('.local/bin/claude');
    const cli = fakeCli();
    const st = await svc(cli.exec).status();
    expect(st).toMatchObject({ binary: { path: bin, source: 'install' }, version: '2.1.348', versionState: 'ok', auth: 'signed-in', authMethod: 'claude.ai', available: true, blockers: [], warnings: [] });
    expect(cli.calls.map((c) => c.args)).toEqual([['--version'], ['auth', 'status', '--json']]);
    expect(cli.calls[0]?.env).toEqual({ PATH: '/usr/bin:/bin', HOME: home, DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' });
    expect(JSON.stringify(st)).not.toMatch(/someone|Secret Org/);
  });

  it.each([
    ['too old', { version: '2.1.347' }, { versionState: 'too-old', available: false }, /older than 2\.1\.348/],
    ['version unreadable', { version: null }, { versionState: 'unknown', available: false }, /version could not be read/],
    ['signed out', { auth: { code: 1, stdout: '{"loggedIn":false}' } }, { auth: 'signed-out', available: false }, /not signed in/],
    ['sign-in unknown', { auth: { code: null, stdout: '' } }, { auth: 'unknown', available: false }, /sign-in state could not be read/],
  ] as const)('%s blocks AI', async (_n, cli, want, msg) => {
    await program('.local/bin/claude');
    const st = await svc(fakeCli(cli).exec).status();
    expect(st).toMatchObject(want);
    expect(st.blockers).toEqual([expect.stringMatching(msg)]);
  });

  it('newer than tested: a warning only', async () => {
    await program('.local/bin/claude');
    const st = await svc(fakeCli({ version: '2.2.0' }).exec).status();
    expect(st).toMatchObject({ versionState: 'newer-than-tested', available: true, blockers: [] });
    expect(st.warnings).toEqual([expect.stringMatching(/2\.2\.0 is newer than 2\.1\.348/)]);
  });

  it('nothing found blocks AI without running anything', async () => {
    const cli = fakeCli();
    const st = await svc(cli.exec).status();
    expect(st).toMatchObject({ binary: null, available: false, blockers: [expect.stringMatching(/not found/)] });
    expect(cli.calls).toEqual([]);
  });

  it('a program chosen in Settings wins; if it disappears AI stops (no silent fallback); automatic detection can be restored', async () => {
    const auto = await program('.local/bin/claude');
    const chosen = await program('custom/claude');
    const s = svc(fakeCli().exec);
    expect((await s.setBinary(chosen)).binary).toEqual({ path: chosen, source: 'settings' });
    expect(JSON.parse(await fs.readFile(path.join(userData, 'ai.json'), 'utf8'))).toEqual({ schemaVersion: 1, claudePath: chosen });
    await fs.rm(chosen);
    const gone = await s.status(true);
    expect(gone).toMatchObject({ binary: null, available: false, binaryProblem: expect.stringMatching(/missing or cannot be run/) });
    expect((await s.setBinary(null)).binary).toEqual({ path: auto, source: 'install' });
    expect(JSON.parse(await fs.readFile(path.join(userData, 'ai.json'), 'utf8'))).toEqual({ schemaVersion: 1 });
  });

  it('refuses a relative path or a file that cannot be run', async () => {
    const s = svc(fakeCli().exec);
    await expect(s.setBinary('claude')).rejects.toThrow(/absolute/);
    await expect(s.setBinary(await program('notes.txt', 0o644))).rejects.toThrow(/cannot be run/);
    await expect(svc(fakeCli().exec, 'win32').setBinary(await program('claude.cmd'))).rejects.toThrow(/claude\.exe/);
    await expect(fs.access(path.join(userData, 'ai.json'))).rejects.toThrow();
  });

  it('G-16: on macOS (verified) personal instructions never block; elsewhere they block until accepted', async () => {
    await program('.local/bin/claude');
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(path.join(home, '.claude/CLAUDE.md'), 'persona');
    expect(await svc(fakeCli().exec, 'darwin').status()).toMatchObject({ personal: { exists: true, exclusionVerified: true, accepted: false }, available: true });
    const linux = svc(fakeCli().exec, 'linux');
    expect(await linux.status()).toMatchObject({ personal: { exists: true, exclusionVerified: false, accepted: false }, available: false, blockers: [expect.stringMatching(/personal Claude instructions/)] });
    expect(await linux.setPersonalAccepted(true)).toMatchObject({ personal: { accepted: true }, available: true });
    expect(await linux.setPersonalAccepted(false)).toMatchObject({ available: false });
    await fs.rm(path.join(home, '.claude/CLAUDE.md'));
    expect(await linux.status(true)).toMatchObject({ personal: { exists: false }, available: true });
  });

  it('keeps the last result until asked to check again; concurrent checks share one run', async () => {
    await program('.local/bin/claude');
    const cli = fakeCli();
    const s = svc(cli.exec);
    await s.status();
    await s.status();
    expect(cli.calls).toHaveLength(2);
    await Promise.all([s.status(true), s.status(true)]);
    expect(cli.calls).toHaveLength(4);
  });

  it('a damaged ai.json blocks AI with a clear message; choosing the program again rewrites it', async () => {
    const bin = await program('.local/bin/claude');
    await fs.writeFile(path.join(userData, 'ai.json'), '{"schemaVersion":1,"claudePath":5}');
    const s = svc(fakeCli().exec);
    expect((await s.status()).blockers).toEqual([expect.stringMatching(/AI settings \(ai\.json\) cannot be read/)]);
    await expect(s.setBinary(bin)).rejects.toThrow(); // the update reads the damaged file first
  });
});

describe('execCapture (real process)', () => {
  it('exit code and stdout; stdin is closed; a missing program and a timeout give no exit code', async () => {
    const env = { PATH: process.env.PATH ?? '' };
    expect(await execCapture(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => { console.log("bye"); process.exit(3); })'], { env, timeoutMs: 10_000 })).toEqual({ code: 3, stdout: 'bye\n' });
    expect(await execCapture(path.join(tmp, 'missing'), [], { env, timeoutMs: 5_000 })).toEqual({ code: null, stdout: '' });
    expect((await execCapture(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { env, timeoutMs: 300 })).code).toBeNull();
  });
});
