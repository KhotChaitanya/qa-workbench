// RuntimeManager (C-10a, design §3.9): where the pinned test runtime lives, whether it is ready, and the
// environment every runtime process gets.
//
// Layout
// - Bundled with the app: the pinned Node (resources/node, from scripts/fetch-node.mjs) and
//   resources/runtime/{manifest.json, pw/package.json, pw/package-lock.json}.
// - Installed per user (C-10b installs and upgrades it):
//     userData/runtime/current.json        {"schemaVersion":1,"version":"<runtimeVersion>"} (pointer, no symlinks)
//     userData/runtime/<version>/pw/       npm ci of the pinned package (lockfile: integrity per package)
//     userData/runtime/ms-playwright/      PLAYWRIGHT_BROWSERS_PATH (browser folders are per revision,
//                                          so versions can share it)
//
// Ready means: the bundled Node answers with the pinned version; current.json names the runtime version
// this app pins; pw/ has exactly the pinned Playwright packages; and every pinned browser folder for the
// installed playwright-core's revisions has Playwright's INSTALLATION_COMPLETE marker.
//
// Environment (runtimeEnv): an allow-list, not the app's own env. PATH is the bundled Node first, then
// only the OS system folders, so no other node/npm/npx on the machine is ever picked up; NODE_OPTIONS,
// npm_config_* and the like are never passed through (S-01 i: PATH, HOME, USER, TMPDIR, LANG suffice).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export interface BrowserArchive {
  /** Path Playwright asks a download host for (PLAYWRIGHT_DOWNLOAD_HOST mirror). */
  path: string;
  /** Where the installer downloads it (Playwright's CDN). */
  url: string;
  size: number;
  sha256: string;
}

export interface RuntimeManifest {
  runtimeVersion: string;
  node: { version: string; archives: Record<string, { file: string; sha256: string }> };
  playwright: { version: string; browsers: string[]; archives: Record<string, BrowserArchive[]> };
}

/** The only host browser archives are downloaded from (design §3.9, PRD §7). */
export const BROWSER_HOST = 'cdn.playwright.dev';

export interface RuntimePaths {
  /** userData/runtime */
  root: string;
  nodeDir: string;
  /** Folder put first on PATH. */
  nodeBinDir: string;
  node: string;
  npmCli: string;
  versionDir: string;
  pwDir: string;
  browsersPath: string;
}

export type RuntimeState = 'ready' | 'not-installed' | 'outdated' | 'broken';

export interface RuntimeStatus {
  state: RuntimeState;
  runtimeVersion: string;
  installedVersion: string | null;
  nodeVersion: string | null;
  problems: string[];
}

export class RuntimeNotReadyError extends Error {
  constructor(readonly status: RuntimeStatus) {
    super(`test runtime is not ready (${status.state}): ${status.problems.join('; ')}`);
    this.name = 'RuntimeNotReadyError';
  }
}

export interface RuntimeManagerOptions {
  /** Folder with manifest.json and pw/ (resources/runtime, or <repo>/runtime in development). */
  templateDir: string;
  /** Folder of the pinned Node (resources/node, or <repo>/vendor/node/<platform>-<arch>). */
  nodeDir: string;
  /** userData/runtime */
  root: string;
  platform?: NodeJS.Platform;
  /** Run a program and return stdout (for `node --version`). */
  run?: (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
}

const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const BROWSER_RE = /^[a-z][a-z0-9-]{0,40}$/;

/** Parse and check runtime/manifest.json. */
export function parseManifest(raw: unknown): RuntimeManifest {
  const m = raw as Partial<RuntimeManifest> | null;
  const fail = (what: string): never => {
    throw new Error(`runtime manifest: ${what}`);
  };
  if (!m || typeof m !== 'object') return fail('not an object');
  if (typeof m.runtimeVersion !== 'string' || !VERSION_RE.test(m.runtimeVersion)) fail('bad runtimeVersion');
  if (!m.node || typeof m.node.version !== 'string' || !SEMVER_RE.test(m.node.version)) fail('bad node.version');
  if (!m.node?.archives || typeof m.node.archives !== 'object') fail('missing node.archives');
  for (const [k, a] of Object.entries(m.node!.archives)) {
    if (!/^(darwin|win32|linux)-(arm64|x64)$/.test(k) || !a || typeof a.file !== 'string' || !SHA_RE.test(String(a.sha256))) fail(`bad node archive ${k}`);
  }
  if (!m.playwright || typeof m.playwright.version !== 'string' || !SEMVER_RE.test(m.playwright.version)) fail('bad playwright.version');
  if (!Array.isArray(m.playwright?.browsers) || !m.playwright!.browsers.every((b) => typeof b === 'string' && BROWSER_RE.test(b))) fail('bad playwright.browsers');
  if (!m.playwright?.archives || typeof m.playwright.archives !== 'object') fail('missing playwright.archives');
  for (const [k, list] of Object.entries(m.playwright!.archives)) {
    if (!/^(darwin|win32|linux)-(arm64|x64)$/.test(k) || !Array.isArray(list) || list.length === 0) fail(`bad browser archives ${k}`);
    for (const a of list) {
      let host = '';
      try {
        const u = new URL(a.url);
        host = u.protocol === 'https:' && !u.username && !u.password && !u.port ? u.hostname : '';
      } catch {
        // invalid URL
      }
      if (host !== BROWSER_HOST) fail(`browser archive URL must be https://${BROWSER_HOST}/...`);
      if (typeof a.path !== 'string' || !/^builds\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.zip$/.test(a.path) || a.path.split('/').some((x) => x === '..' || x === '.')) fail('bad browser archive path');
      if (!SHA_RE.test(String(a.sha256)) || !Number.isInteger(a.size) || a.size <= 0) fail('bad browser archive checksum or size');
    }
  }
  return m as RuntimeManifest;
}

const defaultRun = (file: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, args, { env, timeout: 15_000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8')) as unknown;
}

export class RuntimeManager {
  private manifestCache: RuntimeManifest | null = null;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly o: RuntimeManagerOptions) {
    this.platform = o.platform ?? process.platform;
  }

  async manifest(): Promise<RuntimeManifest> {
    this.manifestCache ??= parseManifest(await readJson(path.join(this.o.templateDir, 'manifest.json')));
    return this.manifestCache;
  }

  /** The shipped pw package template (package.json + package-lock.json). */
  templatePwDir(): string {
    return path.join(this.o.templateDir, 'pw');
  }

  /** The MCP gate script (F2-01c) shipped with the template; run by the pinned Node. */
  mcpGateScript(): string {
    return path.join(this.o.templateDir, 'mcp-gate.cjs');
  }

  /** Paths for a runtime version (default: the one this app pins). */
  async paths(version?: string): Promise<RuntimePaths> {
    const v = version ?? (await this.manifest()).runtimeVersion;
    if (!VERSION_RE.test(v)) throw new Error('bad runtime version');
    const win = this.platform === 'win32';
    const join = win ? path.win32.join : path.posix.join;
    const nodeBinDir = win ? this.o.nodeDir : join(this.o.nodeDir, 'bin');
    return {
      root: this.o.root,
      nodeDir: this.o.nodeDir,
      nodeBinDir,
      node: win ? join(this.o.nodeDir, 'node.exe') : join(nodeBinDir, 'node'),
      npmCli: win ? join(this.o.nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js') : join(this.o.nodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      versionDir: join(this.o.root, v),
      pwDir: join(this.o.root, v, 'pw'),
      browsersPath: join(this.o.root, 'ms-playwright'),
    };
  }

  /** The runtime version current.json points at, or null when there is none (or it is unreadable). */
  async installedVersion(): Promise<string | null> {
    try {
      const c = (await readJson(path.join(this.o.root, 'current.json'))) as { version?: unknown };
      return typeof c.version === 'string' && VERSION_RE.test(c.version) ? c.version : null;
    } catch {
      return null;
    }
  }

  async status(): Promise<RuntimeStatus> {
    const m = await this.manifest();
    const problems: string[] = [];
    const p = await this.paths();
    const out = (state: RuntimeState): RuntimeStatus => ({ state, runtimeVersion: m.runtimeVersion, installedVersion: installed, nodeVersion, problems });

    // 1. Bundled Node (part of the app; a problem here is a broken install of the app itself).
    let nodeVersion: string | null = null;
    if (!existsSync(p.node)) problems.push(`bundled Node not found at ${p.node}`);
    else {
      try {
        nodeVersion = (await (this.o.run ?? defaultRun)(p.node, ['--version'], runtimeEnv(p, process.env, this.platform))).trim();
        if (nodeVersion !== `v${m.node.version}`) problems.push(`bundled Node is ${nodeVersion}, expected v${m.node.version}`);
      } catch (e) {
        problems.push(`bundled Node does not run: ${(e as Error).message}`);
      }
    }
    if (!existsSync(p.npmCli)) problems.push('bundled npm not found');
    const installed = await this.installedVersion();
    if (problems.length > 0) return out('broken');

    // 2. Installed runtime.
    if (installed === null) return (problems.push('test runtime not installed'), out('not-installed'));
    if (installed !== m.runtimeVersion) return (problems.push(`installed runtime ${installed}, this app needs ${m.runtimeVersion}`), out('outdated'));

    // 3. Pinned packages, then 4. browsers for the installed playwright-core's revisions.
    problems.push(...(await this.checkPackages(p.pwDir)));
    if (problems.length > 0) return out('broken');
    problems.push(...(await this.checkBrowsers(p.pwDir, p.browsersPath)));
    return out(problems.length > 0 ? 'broken' : 'ready');
  }

  /** Problems with the pinned packages in a pw folder (empty = all pinned versions present). */
  async checkPackages(pwDir: string): Promise<string[]> {
    const m = await this.manifest();
    const problems: string[] = [];
    const pkgVersion = async (name: string) => {
      try {
        return ((await readJson(path.join(pwDir, 'node_modules', ...name.split('/'), 'package.json'))) as { version?: string }).version ?? null;
      } catch {
        return null;
      }
    };
    const template = (await readJson(path.join(this.o.templateDir, 'pw', 'package.json'))) as { dependencies?: Record<string, string> };
    for (const [name, want] of Object.entries(template.dependencies ?? {})) {
      const got = await pkgVersion(name);
      if (got !== want) problems.push(got === null ? `${name} missing` : `${name} is ${got}, pinned ${want}`);
    }
    for (const name of ['playwright', 'playwright-core']) {
      const got = await pkgVersion(name);
      if (got !== m.playwright.version) problems.push(`${name} is ${got ?? 'missing'}, pinned ${m.playwright.version}`);
    }
    return problems;
  }

  /** Browser folders (name-revision) the pw folder's playwright-core needs; null if unreadable. */
  async browserDirs(pwDir: string): Promise<{ name: string; dir: string }[] | null> {
    const m = await this.manifest();
    try {
      const b = (await readJson(path.join(pwDir, 'node_modules', 'playwright-core', 'browsers.json'))) as { browsers: { name: string; revision: string }[] };
      const out: { name: string; dir: string }[] = [];
      for (const name of m.playwright.browsers) {
        const entry = b.browsers.find((x) => x.name === name);
        if (!entry || !/^\d+$/.test(entry.revision)) return null;
        out.push({ name: `${name} r${entry.revision}`, dir: `${name.replace(/-/g, '_')}-${entry.revision}` });
      }
      return out;
    } catch {
      return null;
    }
  }

  /** Problems with the browsers a pw folder needs (each must carry Playwright's INSTALLATION_COMPLETE). */
  async checkBrowsers(pwDir: string, browsersPath: string): Promise<string[]> {
    const dirs = await this.browserDirs(pwDir);
    if (!dirs) return ['playwright-core browsers.json unreadable or missing a pinned browser'];
    return dirs.filter((d) => !existsSync(path.join(browsersPath, d.dir, 'INSTALLATION_COMPLETE'))).map((d) => `browser ${d.name} not installed`);
  }

  /** Paths of a ready runtime; throws RuntimeNotReadyError otherwise (the UI offers install/repair, C-10b). */
  async ensure(): Promise<RuntimePaths> {
    const s = await this.status();
    if (s.state !== 'ready') throw new RuntimeNotReadyError(s);
    return this.paths();
  }

  /** Environment for a runtime process (see runtimeEnv); `extra` is added last. */
  async env(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    return { ...runtimeEnv(await this.paths(), process.env, this.platform), ...extra };
  }
}

const POSIX_KEEP = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ'];
const WIN_KEEP = ['USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles'];

/** Look a variable up the way the OS does (case-insensitive on Windows). */
function lookup(base: NodeJS.ProcessEnv, name: string, win: boolean): string | undefined {
  if (!win) return base[name];
  const k = Object.keys(base).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? undefined : base[k];
}

/** Allow-listed environment for runtime processes (Playwright, MCP, npm). */
export function runtimeEnv(p: RuntimePaths, base: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const win = platform === 'win32';
  const env: Record<string, string> = {};
  for (const k of win ? WIN_KEEP : POSIX_KEEP) {
    const v = lookup(base, k, win);
    if (v !== undefined && v !== '') env[k] = v;
  }
  if (win) {
    const sys = env.SystemRoot ?? 'C:\\Windows';
    env.Path = [p.nodeBinDir, `${sys}\\System32`, sys, `${sys}\\System32\\Wbem`, `${sys}\\System32\\WindowsPowerShell\\v1.0`].join(';');
  } else {
    env.PATH = [p.nodeBinDir, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  }
  env.PLAYWRIGHT_BROWSERS_PATH = p.browsersPath;
  env.NO_UPDATE_NOTIFIER = '1';
  env.npm_config_update_notifier = 'false';
  env.npm_config_fund = 'false';
  env.npm_config_audit = 'false';
  return env;
}
