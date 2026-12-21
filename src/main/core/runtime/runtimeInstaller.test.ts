import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeInstaller, type ExecOptions } from './runtimeInstaller';
import { parseManifest, RuntimeManager } from './runtimeManager';

const repo = path.resolve(__dirname, '../../../..');
const PW = JSON.parse(readFileSync(path.join(repo, 'runtime/pw/package.json'), 'utf8')) as { dependencies: Record<string, string> };
const KEY = 'darwin-arm64';

// Small synthetic archives stand in for the real zips.
const CONTENT: Record<string, Buffer> = {
  'builds/cft/1/chrome.zip': Buffer.alloc(300_000, 7),
  'builds/cft/1/shell.zip': Buffer.alloc(120_000, 3),
  'builds/ffmpeg/1013/ffmpeg.zip': Buffer.from('ffmpeg-archive'),
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const archives = () =>
  Object.entries(CONTENT).map(([p, b]) => ({ path: p, url: `https://cdn.playwright.dev/dl/${p}`, size: b.length, sha256: sha(b) }));

function manifest(runtimeVersion: string, over: Record<string, unknown> = {}) {
  return {
    runtimeVersion,
    node: { version: '24.24.0', archives: { [KEY]: { file: 'node.tar.gz', sha256: 'a'.repeat(64) } } },
    playwright: { version: '1.66.1', browsers: ['chromium', 'chromium-headless-shell', 'ffmpeg'], archives: { [KEY]: archives() } },
    ...over,
  };
}

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'qawb-install-')));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const put = (rel: string, body: string | object | Buffer = '') => {
  const f = path.join(tmp, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const root = () => path.join(tmp, 'runtime');
const pointer = () => JSON.parse(readFileSync(path.join(root(), 'current.json'), 'utf8')) as { version: string; previous: string | null };

/** Fake CDN: serves CONTENT, honours Range, can fail once after N bytes. */
function cdn(o: { failAfter?: number; corrupt?: string } = {}) {
  const requests: { url: string; range?: string }[] = [];
  let failed = false;
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const rel = url.replace('https://cdn.playwright.dev/dl/', '');
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    requests.push({ url: rel, range });
    let body = CONTENT[rel];
    if (!body) return new Response(null, { status: 404 });
    if (o.corrupt === rel) body = Buffer.concat([body.subarray(0, -1), Buffer.from([0])]);
    const start = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
    const part = body.subarray(start);
    if (o.failAfter !== undefined && !failed && rel === 'builds/cft/1/chrome.zip') {
      failed = true;
      const cut = part.subarray(0, o.failAfter);
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(cut));
          // A reset arrives after the bytes before it were received.
          setTimeout(() => c.error(new Error('connection reset')), 30);
        },
      });
      return new Response(stream, { status: start ? 206 : 200 });
    }
    return new Response(new Uint8Array(part), { status: start ? 206 : 200 });
  }) as typeof fetch;
  return { fetch: f, requests };
}

/** Fake npm ci + playwright install, behaving like the real ones on disk. */
function fakeExec(o: { revision?: string; browserFail?: boolean; askExtra?: string } = {}) {
  const calls: { tool: string; args: string[]; o: ExecOptions }[] = [];
  const exec = async (file: string, args: string[], eo: ExecOptions) => {
    const tool = args[1] === 'ci' ? 'npm' : 'playwright';
    calls.push({ tool, args, o: eo });
    if (tool === 'npm') {
      for (const [name, v] of Object.entries({ ...PW.dependencies, playwright: '1.66.1', 'playwright-core': '1.66.1' })) {
        const d = path.join(eo.cwd, 'node_modules', ...name.split('/'));
        mkdirSync(d, { recursive: true });
        writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version: v }));
      }
      const r = o.revision ?? '1260';
      writeFileSync(path.join(eo.cwd, 'node_modules/playwright-core/browsers.json'), JSON.stringify({ browsers: [{ name: 'chromium', revision: r }, { name: 'chromium-headless-shell', revision: r }, { name: 'ffmpeg', revision: '1013' }] }));
      return;
    }
    // playwright install: fetch every archive from the mirror, then write the browser folders.
    const host = eo.env.PLAYWRIGHT_DOWNLOAD_HOST!;
    for (const rel of [...Object.keys(CONTENT), ...(o.askExtra ? [o.askExtra] : [])]) {
      const res = await fetch(`${host}/${rel}`);
      if (res.status !== 200) throw new Error(`download ${rel}: ${res.status}`);
      const got = Buffer.from(await res.arrayBuffer());
      if (!got.equals(CONTENT[rel]!)) throw new Error(`mirror served wrong bytes for ${rel}`);
    }
    if (o.browserFail) throw new Error('playwright install exited with code 1');
    const r = o.revision ?? '1260';
    for (const d of [`chromium-${r}`, `chromium_headless_shell-${r}`, 'ffmpeg-1013']) {
      mkdirSync(path.join(eo.env.PLAYWRIGHT_BROWSERS_PATH!, d), { recursive: true });
      writeFileSync(path.join(eo.env.PLAYWRIGHT_BROWSERS_PATH!, d, 'INSTALLATION_COMPLETE'), '');
    }
  };
  return { exec, calls };
}

function setup(version = '1', nodeVersion = 'v24.24.0') {
  put('tpl/manifest.json', manifest(version));
  put('tpl/pw/package.json', PW);
  put('tpl/pw/package-lock.json', { lockfileVersion: 3 });
  put('node/bin/node', '#!/bin/sh\n');
  put('node/lib/node_modules/npm/bin/npm-cli.js');
  return new RuntimeManager({ templateDir: path.join(tmp, 'tpl'), nodeDir: path.join(tmp, 'node'), root: root(), platform: 'darwin', run: async () => nodeVersion });
}

function installer(mgr: RuntimeManager, f: ReturnType<typeof cdn>, e: ReturnType<typeof fakeExec>, signal?: AbortSignal) {
  const log: string[] = [];
  const progress: number[] = [];
  const inst = new RuntimeInstaller({ manager: mgr, exec: e.exec, fetch: f.fetch, platformKey: KEY, log: (l) => log.push(l), progress: (p) => progress.push(p), signal });
  return { inst, log, progress };
}

describe('RuntimeInstaller', () => {
  it('installs from scratch: npm ci isolated, verified archives served to Playwright from a local mirror', async () => {
    const mgr = setup();
    const f = cdn();
    const e = fakeExec();
    const { inst, progress } = installer(mgr, f, e);
    const st = await inst.install();
    expect(st.state).toBe('ready');
    expect(pointer()).toMatchObject({ version: '1', previous: null });
    const npm = e.calls.find((c) => c.tool === 'npm')!;
    expect(npm.args).toEqual(expect.arrayContaining(['ci', '--ignore-scripts', '--registry=https://registry.npmjs.org/']));
    // Separate empty files: npm refuses one file as both (found in the real install).
    expect(npm.args.find((a) => a.startsWith('--userconfig='))).toMatch(/empty-user-npmrc$/);
    expect(npm.args.find((a) => a.startsWith('--globalconfig='))).toMatch(/empty-global-npmrc$/);
    expect(npm.o.cwd).toBe(path.join(root(), '.staging-1', 'pw')); // built in staging
    const pw = e.calls.find((c) => c.tool === 'playwright')!;
    expect(pw.args.slice(-4)).toEqual(['install', 'chromium', 'chromium-headless-shell', 'ffmpeg']);
    expect(pw.o.env.PLAYWRIGHT_DOWNLOAD_HOST).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(pw.o.env.NODE_OPTIONS).toBeUndefined();
    expect(f.requests.map((r) => r.url).sort()).toEqual(Object.keys(CONTENT).sort());
    expect(existsSync(path.join(root(), '.staging-1'))).toBe(false);
    expect(progress.at(-1)).toBe(1);
    // A second call has nothing to do.
    expect((await inst.install()).state).toBe('ready');
    expect(e.calls).toHaveLength(2);
  });

  it('a corrupted archive is deleted and nothing is switched', async () => {
    const mgr = setup();
    const f = cdn({ corrupt: 'builds/cft/1/shell.zip' });
    const e = fakeExec();
    await expect(installer(mgr, f, e).inst.install()).rejects.toThrow(/shell\.zip: checksum mismatch .* the file was deleted/);
    expect(existsSync(path.join(root(), '.staging-1', 'downloads', 'builds', 'cft', '1', 'shell.zip'))).toBe(false);
    expect(existsSync(path.join(root(), 'current.json'))).toBe(false);
    expect(e.calls.map((c) => c.tool)).toEqual(['npm']); // Playwright never ran
  });

  it('an interrupted download resumes with a Range request', async () => {
    const mgr = setup();
    const f = cdn({ failAfter: 100_000 });
    const e = fakeExec();
    await expect(installer(mgr, f, e).inst.install()).rejects.toThrow(/chrome\.zip: download failed .* resumes on the next try/);
    const partial = path.join(root(), '.staging-1', 'downloads', 'builds', 'cft', '1', 'chrome.zip');
    expect(readFileSync(partial).length).toBe(100_000);
    const { inst, log } = installer(mgr, f, e);
    expect((await inst.install()).state).toBe('ready');
    const chrome = f.requests.filter((r) => r.url === 'builds/cft/1/chrome.zip');
    expect(chrome.map((r) => r.range ?? null)).toEqual([null, 'bytes=100000-']);
    expect(log.some((l) => l.includes('resuming at 100000 bytes'))).toBe(true);
  });

  it('upgrade keeps the previous version and its browsers, and prunes the rest', async () => {
    // Version 0 is installed and in use (browser revision 1250); an older version 00 and a stray browser exist.
    const old = setup('0');
    expect((await installer(old, cdn(), fakeExec({ revision: '1250' })).inst.install()).state).toBe('ready');
    put('runtime/00/pw/x', 'old');
    put('runtime/ms-playwright/chromium-1100/INSTALLATION_COMPLETE');
    put('runtime/.trash-9-1/x');

    const mgr = setup('1');
    const st = await installer(mgr, cdn(), fakeExec({ revision: '1260' })).inst.install();
    expect(st.state).toBe('ready');
    expect(pointer()).toMatchObject({ version: '1', previous: '0' });
    const dirs = readdirSync(root()).sort();
    expect(dirs).toEqual(expect.arrayContaining(['0', '1', 'ms-playwright', 'current.json']));
    expect(dirs).not.toContain('00');
    expect(dirs.some((d) => d.startsWith('.trash-'))).toBe(false);
    expect(readdirSync(path.join(root(), 'ms-playwright')).sort()).toEqual([
      'chromium-1250', 'chromium-1260', 'chromium_headless_shell-1250', 'chromium_headless_shell-1260', 'ffmpeg-1013',
    ]);
  });

  it('an upgrade that keeps the same browser revisions downloads no browsers', async () => {
    await installer(setup('1'), cdn(), fakeExec({ revision: '1260' })).inst.install();
    const f = cdn();
    const e = fakeExec({ revision: '1260' });
    const { inst, log } = installer(setup('2'), f, e);
    expect((await inst.install()).state).toBe('ready');
    expect(f.requests).toHaveLength(0);
    expect(e.calls.map((c) => c.tool)).toEqual(['npm']);
    expect(log).toContain('browsers for this version are already installed');
    expect(pointer()).toMatchObject({ version: '2', previous: '1' });
  });

  it('after an app downgrade the kept version is switched back without downloading', async () => {
    const v1 = setup('1');
    await installer(v1, cdn(), fakeExec({ revision: '1260' })).inst.install();
    const v2 = setup('2');
    await installer(v2, cdn(), fakeExec({ revision: '1270' })).inst.install();
    expect(pointer()).toMatchObject({ version: '2', previous: '1' });

    const back = setup('1'); // older app again
    expect((await back.status()).state).toBe('outdated');
    const f = cdn();
    const e = fakeExec();
    const { inst, log } = installer(back, f, e);
    expect((await inst.install()).state).toBe('ready');
    expect(pointer()).toMatchObject({ version: '1', previous: '2' });
    expect(e.calls).toHaveLength(0);
    expect(f.requests).toHaveLength(0);
    expect(log[0]).toMatch(/already on disk and complete; switching/);
  });

  it('a failed browser install leaves the runtime in use untouched; downloads are kept for the retry', async () => {
    const old = setup('0');
    await installer(old, cdn(), fakeExec({ revision: '1250' })).inst.install();
    const mgr = setup('1');
    await expect(installer(mgr, cdn(), fakeExec({ browserFail: true })).inst.install()).rejects.toThrow(/exited with code 1/);
    expect(pointer()).toMatchObject({ version: '0' });
    expect(existsSync(path.join(root(), '0', 'pw', 'node_modules'))).toBe(true);
    expect(existsSync(path.join(root(), '1'))).toBe(false);
    expect(existsSync(path.join(root(), '.staging-1', 'downloads', 'builds', 'ffmpeg', '1013', 'ffmpeg.zip'))).toBe(true);
    // Retry: verified downloads are reused, not fetched again.
    const f = cdn();
    expect((await installer(mgr, f, fakeExec()).inst.install()).state).toBe('ready');
    expect(f.requests).toHaveLength(0);
  });

  it('the mirror refuses anything that is not a pinned archive, and the install fails', async () => {
    const mgr = setup();
    await expect(installer(mgr, cdn(), fakeExec({ askExtra: 'builds/cft/1/other.zip' })).inst.install()).rejects.toThrow(/other\.zip: 404/);
    expect(existsSync(path.join(root(), 'current.json'))).toBe(false);
  });

  it('refuses to start with a broken bundled Node, and stops when cancelled', async () => {
    const bad = setup('1', 'v20.0.0');
    await expect(installer(bad, cdn(), fakeExec()).inst.install()).rejects.toThrow(/bundled Node is broken; reinstall QA Workbench/);
    const mgr = setup();
    const ctrl = new AbortController();
    const e = fakeExec();
    const wrapped = async (file: string, args: string[], o: ExecOptions) => {
      await e.exec(file, args, o);
      ctrl.abort(); // cancel right after npm ci
    };
    const inst = new RuntimeInstaller({ manager: mgr, exec: wrapped, fetch: cdn().fetch, platformKey: KEY, signal: ctrl.signal });
    await expect(inst.install()).rejects.toThrow(/cancelled/);
    expect(existsSync(path.join(root(), 'current.json'))).toBe(false);
  });

  it('a platform without pinned browsers is refused', async () => {
    const mgr = setup();
    const inst = new RuntimeInstaller({ manager: mgr, exec: fakeExec().exec, fetch: cdn().fetch, platformKey: 'win32-arm64' });
    await expect(inst.install()).rejects.toThrow(/no pinned browsers for win32-arm64/);
  });
});

describe('manifest browser archives', () => {
  const base = manifest('1');
  const withArchive = (a: Record<string, unknown>) => ({ ...base, playwright: { ...base.playwright, archives: { [KEY]: [{ ...archives()[0], ...a }] } } });
  it.each([
    ['http', { url: 'http://cdn.playwright.dev/x.zip' }],
    ['other host', { url: 'https://evil.example.com/x.zip' }],
    ['look-alike host', { url: 'https://cdn.playwright.dev.evil.com/x.zip' }],
    ['credentials', { url: 'https://u:p@cdn.playwright.dev/x.zip' }],
    ['path traversal', { path: 'builds/../x.zip' }],
    ['absolute path', { path: '/builds/x.zip' }],
    ['bad sha', { sha256: 'abc' }],
    ['no size', { size: 0 }],
  ])('rejects %s', (_n, a) => expect(() => parseManifest(withArchive(a))).toThrow(/runtime manifest/));
  it('accepts a pinned archive', () => expect(() => parseManifest(base)).not.toThrow());
});
