// RuntimeInstaller (C-10b, design §3.9): installs or repairs the pinned test runtime without ever
// touching the one in use until the final pointer write.
//
// 1. A kept runtime of the pinned version that still passes every check (e.g. after an app downgrade)
//    is reused: only the pointer changes.
// 2. Otherwise everything is built in userData/runtime/.staging-<version>/:
//    - packages: `npm ci` with the bundled Node/npm from the shipped lockfile (sha512 integrity for every
//      package), scripts off, user/global npm config replaced by an empty file, registry fixed to npmjs;
//    - browsers: each pinned archive is downloaded from cdn.playwright.dev into staging/downloads
//      (resumed with a Range request after an interruption) and its SHA-256 checked against the shipped
//      manifest. Playwright does not check archives itself, so `playwright install` then runs against a
//      local 127.0.0.1 mirror that serves only those verified files (PLAYWRIGHT_DOWNLOAD_HOST); any other
//      request gets 404 and the install fails. Browsers land in the shared ms-playwright folder (one
//      folder per revision; the runtime in use never shares a half-written one: Playwright writes
//      INSTALLATION_COMPLETE last).
// 3. Swap: staging/pw moves to runtime/<version>/pw, then current.json is replaced atomically
//    (temp file + rename) and keeps the previous version's name. The previous version is kept for
//    rollback; older versions and browser revisions neither of them uses are deleted afterwards.
// 4. If the final check fails, the old pointer is restored.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BrowserArchive, RuntimeManager, RuntimeStatus } from './runtimeManager';

export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface RuntimeInstallerOptions {
  manager: RuntimeManager;
  /** Run a program to completion; throws on a non-zero exit (main: runProcess inside the install job). */
  exec: (file: string, args: string[], o: ExecOptions) => Promise<void>;
  /** Platform key of the pinned browser archives (default `${process.platform}-${process.arch}`). */
  platformKey?: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  progress?: (value: number) => void;
  signal?: AbortSignal;
  now?: () => Date;
  /** A download that receives nothing for this long is aborted (default 60 s). */
  stallMs?: number;
}

export const NPM_TIMEOUT_MS = 10 * 60_000;
export const BROWSER_INSTALL_TIMEOUT_MS = 15 * 60_000;

interface Pointer {
  schemaVersion: 1;
  version: string;
  previous: string | null;
  installedAt: string;
}

const VERSION_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const BROWSER_DIR_RE = /^[a-z][a-z0-9_]*-\d+$/;

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

export class RuntimeInstaller {
  private running: Promise<RuntimeStatus> | null = null;

  constructor(private readonly o: RuntimeInstallerOptions) {}

  /** Install, repair or switch to the pinned runtime. Concurrent calls share one install. */
  install(): Promise<RuntimeStatus> {
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  private check(): void {
    if (this.o.signal?.aborted) throw new Error('runtime install cancelled');
  }

  private async run(): Promise<RuntimeStatus> {
    const mgr = this.o.manager;
    const before = await mgr.status();
    if (before.state === 'ready') return before;
    if (before.nodeVersion === null || before.problems.some((x) => x.startsWith('bundled '))) {
      throw new Error(`the app's bundled Node is broken; reinstall QA Workbench (${before.problems.join('; ')})`);
    }
    const m = await mgr.manifest();
    const p = await mgr.paths();
    const root = p.root;
    await mkdir(root, { recursive: true });
    const oldPointer = await this.readPointer(root);

    // 1. A kept copy of the pinned version that is still complete: just point at it.
    if (existsSync(p.pwDir) && (await mgr.checkPackages(p.pwDir)).length === 0 && (await mgr.checkBrowsers(p.pwDir, p.browsersPath)).length === 0) {
      this.log(`runtime ${m.runtimeVersion} is already on disk and complete; switching to it`);
      return this.commit(root, m.runtimeVersion, oldPointer);
    }

    const key = this.o.platformKey ?? `${process.platform}-${process.arch}`;
    const archives = m.playwright.archives[key];
    if (!archives) throw new Error(`no pinned browsers for ${key}`);

    // 2. Staging.
    const staging = path.join(root, `.staging-${m.runtimeVersion}`);
    const stagedPw = path.join(staging, 'pw');
    await rm(stagedPw, { recursive: true, force: true }); // packages restart; downloads resume
    await mkdir(stagedPw, { recursive: true });
    for (const f of ['package.json', 'package-lock.json']) await copyFile(path.join(mgr.templatePwDir(), f), path.join(stagedPw, f));
    // npm refuses one file as both user and global config, so two empty files.
    const userrc = path.join(staging, 'empty-user-npmrc');
    const globalrc = path.join(staging, 'empty-global-npmrc');
    await writeFile(userrc, '');
    await writeFile(globalrc, '');
    const env = await mgr.env();
    this.check();
    this.o.progress?.(0.02);
    this.log('installing packages (npm ci)');
    await this.o.exec(
      p.node,
      [p.npmCli, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/', `--userconfig=${userrc}`, `--globalconfig=${globalrc}`, `--cache=${path.join(root, '.npm-cache')}`],
      { cwd: stagedPw, env, timeoutMs: NPM_TIMEOUT_MS },
    );
    const pkgProblems = await mgr.checkPackages(stagedPw);
    if (pkgProblems.length > 0) throw new Error(`packages do not match the pins: ${pkgProblems.join('; ')}`);
    this.o.progress?.(0.2);

    // Browsers: verified downloads, then Playwright installs from the local mirror. Skipped when every
    // browser revision this version needs is already installed and complete (same revisions as before).
    if ((await mgr.checkBrowsers(stagedPw, p.browsersPath)).length === 0) {
      this.log('browsers for this version are already installed');
    } else {
      await this.installBrowsers(staging, stagedPw, archives, env, p.node, p.browsersPath, m.playwright.browsers);
    }
    this.o.progress?.(0.9);
    this.check();

    // 3. Swap: move the staged packages into place, then flip the pointer.
    if (existsSync(p.versionDir)) await rename(p.versionDir, path.join(root, `.trash-${m.runtimeVersion}-${Date.now()}`));
    await mkdir(p.versionDir, { recursive: true });
    await rename(stagedPw, p.pwDir);
    const status = await this.commit(root, m.runtimeVersion, oldPointer);
    await rm(staging, { recursive: true, force: true });
    return status;
  }

  private async installBrowsers(staging: string, stagedPw: string, archives: BrowserArchive[], env: Record<string, string>, node: string, browsersPath: string, browsers: string[]): Promise<void> {
    const downloads = path.join(staging, 'downloads');
    const total = archives.reduce((n, a) => n + a.size, 0);
    let done = 0;
    for (const a of archives) {
      this.check();
      await this.download(a, path.join(downloads, ...a.path.split('/')), (bytes) => this.o.progress?.(0.2 + (0.6 * (done + bytes)) / total));
      done += a.size;
    }
    this.log('installing browsers from verified archives');
    const mirror = await serveVerified(downloads, archives);
    try {
      await this.o.exec(node, [path.join(stagedPw, 'node_modules', 'playwright', 'cli.js'), 'install', ...browsers], {
        cwd: stagedPw,
        env: { ...env, PLAYWRIGHT_DOWNLOAD_HOST: mirror.url },
        timeoutMs: BROWSER_INSTALL_TIMEOUT_MS,
      });
    } finally {
      await mirror.close();
    }
    if (mirror.refused.length > 0) throw new Error(`Playwright asked for unpinned files: ${mirror.refused.join(', ')}`);
    const browserProblems = await this.o.manager.checkBrowsers(stagedPw, browsersPath);
    if (browserProblems.length > 0) throw new Error(browserProblems.join('; '));
  }

  /** Point at `version`, check it, prune; restore the old pointer if the check fails. */
  private async commit(root: string, version: string, oldPointer: Pointer | null): Promise<RuntimeStatus> {
    const previous = oldPointer && oldPointer.version !== version && existsSync(path.join(root, oldPointer.version)) ? oldPointer.version : (oldPointer?.previous ?? null);
    await this.writePointer(root, { schemaVersion: 1, version, previous: previous === version ? null : previous, installedAt: (this.o.now?.() ?? new Date()).toISOString() });
    const status = await this.o.manager.status();
    if (status.state !== 'ready') {
      if (oldPointer) await this.writePointer(root, oldPointer);
      else await rm(path.join(root, 'current.json'), { force: true });
      throw new Error(`the new runtime failed its check and the previous one stays active: ${status.problems.join('; ')}`);
    }
    await this.prune(root, version, previous === version ? null : previous).catch((e: unknown) => this.log(`cleanup skipped: ${(e as Error).message}`));
    this.o.progress?.(1);
    this.log(`runtime ${version} ready${previous ? ` (previous ${previous} kept)` : ''}`);
    return status;
  }

  private async readPointer(root: string): Promise<Pointer | null> {
    try {
      const c = JSON.parse(await readFile(path.join(root, 'current.json'), 'utf8')) as Partial<Pointer>;
      if (typeof c.version !== 'string' || !VERSION_DIR_RE.test(c.version)) return null;
      const previous = typeof c.previous === 'string' && VERSION_DIR_RE.test(c.previous) ? c.previous : null;
      return { schemaVersion: 1, version: c.version, previous, installedAt: typeof c.installedAt === 'string' ? c.installedAt : '' };
    } catch {
      return null;
    }
  }

  /** Atomic replace: write a temp file, then rename over current.json. */
  private async writePointer(root: string, ptr: Pointer): Promise<void> {
    const tmp = path.join(root, `.current-${process.pid}-${Date.now()}.json`);
    await writeFile(tmp, `${JSON.stringify(ptr, null, 2)}\n`);
    await rename(tmp, path.join(root, 'current.json'));
  }

  /** Delete versions other than current/previous, leftovers, and browser revisions neither uses. */
  private async prune(root: string, current: string, previous: string | null): Promise<void> {
    const keep = new Set([current, previous].filter((v): v is string => v !== null));
    const used = new Set<string>();
    for (const v of keep) for (const d of (await this.o.manager.browserDirs(path.join(root, v, 'pw'))) ?? []) used.add(d.dir);
    for (const e of await readdir(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const stale = e.name.startsWith('.trash-') || (e.name.startsWith('.staging-') && e.name !== `.staging-${current}`) || (VERSION_DIR_RE.test(e.name) && e.name !== 'ms-playwright' && !keep.has(e.name));
      if (stale) await rm(path.join(root, e.name), { recursive: true, force: true });
    }
    const browsers = path.join(root, 'ms-playwright');
    if (!existsSync(browsers)) return;
    for (const e of await readdir(browsers, { withFileTypes: true })) {
      if (e.isDirectory() && BROWSER_DIR_RE.test(e.name) && !used.has(e.name)) {
        this.log(`removing unused browser ${e.name}`);
        await rm(path.join(browsers, e.name), { recursive: true, force: true });
      }
    }
  }

  /** Download one archive with resume; keep it only if its SHA-256 matches the pin. */
  private async download(a: BrowserArchive, file: string, onBytes: (n: number) => void): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const have = existsSync(file) ? (await stat(file)).size : 0;
    if (have === a.size && (await sha256File(file)) === a.sha256) {
      this.log(`${a.path}: already downloaded and verified`);
      onBytes(a.size);
      return;
    }
    if (have > a.size) await rm(file, { force: true });
    const from = have > 0 && have < a.size ? have : 0;
    this.log(`${a.path}: downloading${from ? ` (resuming at ${from} bytes)` : ''}`);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    this.o.signal?.addEventListener('abort', onAbort);
    let stall: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(stall);
      stall = setTimeout(() => ctrl.abort(), this.o.stallMs ?? 60_000);
    };
    try {
      arm();
      const res = await (this.o.fetch ?? fetch)(a.url, { headers: from ? { Range: `bytes=${from}-` } : {}, signal: ctrl.signal, redirect: 'follow' });
      const resumed = from > 0 && res.status === 206;
      if (!(res.status === 200 || resumed) || !res.body) throw new Error(`${a.path}: HTTP ${res.status}`);
      let got = resumed ? from : 0;
      const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
      body.on('data', (c: Buffer) => {
        got += c.length;
        if (got > a.size) ctrl.abort();
        arm();
        onBytes(got);
      });
      await pipeline(body, createWriteStream(file, { flags: resumed ? 'a' : 'w' }));
    } catch (e) {
      if (this.o.signal?.aborted) throw new Error('runtime install cancelled', { cause: e });
      throw new Error(`${a.path}: download failed (${(e as Error).message}); it resumes on the next try`, { cause: e });
    } finally {
      clearTimeout(stall);
      this.o.signal?.removeEventListener('abort', onAbort);
    }
    const sha = await sha256File(file);
    if (sha !== a.sha256) {
      await rm(file, { force: true });
      throw new Error(`${a.path}: checksum mismatch (got ${sha}, pinned ${a.sha256}); the file was deleted`);
    }
  }
}

/** Serve exactly the verified archives on 127.0.0.1; anything else is 404 and recorded. */
async function serveVerified(dir: string, archives: BrowserArchive[]): Promise<{ url: string; refused: string[]; close: () => Promise<void> }> {
  const allowed = new Map(archives.map((a) => [`/${a.path}`, path.join(dir, ...a.path.split('/'))]));
  const refused: string[] = [];
  const server = http.createServer((req, res) => {
    const file = req.method === 'GET' ? allowed.get(new URL(req.url ?? '/', 'http://x').pathname) : undefined;
    if (!file) {
      refused.push(String(req.url).slice(0, 200));
      res.writeHead(404).end();
      return;
    }
    void stat(file).then(
      (st) => {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': st.size });
        createReadStream(file).pipe(res);
      },
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((r, j) => {
    server.once('error', j);
    server.listen(0, '127.0.0.1', () => r());
  });
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    refused,
    close: () => new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
}
