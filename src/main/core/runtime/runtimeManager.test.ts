import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseManifest, RuntimeManager, RuntimeNotReadyError, runtimeEnv, type RuntimePaths } from './runtimeManager';

const repo = path.resolve(__dirname, '../../../..');
const MANIFEST = JSON.parse(readFileSync(path.join(repo, 'runtime/manifest.json'), 'utf8')) as Record<string, unknown>;
const PW = JSON.parse(readFileSync(path.join(repo, 'runtime/pw/package.json'), 'utf8')) as { dependencies: Record<string, string> };

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'qawb-runtime-')));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const put = (rel: string, body: string | object = '') => {
  const f = path.join(tmp, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
};

function setup(nodeVersion = 'v24.24.0') {
  put('tpl/manifest.json', MANIFEST);
  put('tpl/pw/package.json', PW);
  put('node/bin/node', '#!/bin/sh\n');
  put('node/lib/node_modules/npm/bin/npm-cli.js');
  const calls: string[][] = [];
  const rm = new RuntimeManager({
    templateDir: path.join(tmp, 'tpl'), nodeDir: path.join(tmp, 'node'), root: path.join(tmp, 'runtime'), platform: process.platform === 'win32' ? 'linux' : process.platform,
    run: async (file, args) => (calls.push([file, ...args]), `${nodeVersion}\n`),
  });
  return { rm, calls };
}

function installPackages(over: Record<string, string> = {}) {
  for (const [name, v] of Object.entries({ ...PW.dependencies, playwright: '1.66.1', 'playwright-core': '1.66.1', ...over })) put(`runtime/1/pw/node_modules/${name}/package.json`, { name, version: v });
  put('runtime/1/pw/node_modules/playwright-core/browsers.json', {
    browsers: [
      { name: 'chromium', revision: '1260' },
      { name: 'chromium-headless-shell', revision: '1260' },
      { name: 'ffmpeg', revision: '1013' },
      { name: 'firefox', revision: '1500' },
    ],
  });
}

describe('parseManifest', () => {
  it('accepts the shipped manifest', () => {
    const m = parseManifest(MANIFEST);
    expect(m.node.version).toBe('24.24.0');
    expect(Object.keys(m.node.archives).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64']);
  });
  it.each([
    ['no version', { ...MANIFEST, runtimeVersion: '../x' }],
    ['bad node', { ...MANIFEST, node: { version: '24', archives: {} } }],
    ['bad sha', { ...MANIFEST, node: { version: '24.24.0', archives: { 'darwin-arm64': { file: 'x', sha256: 'abc' } } } }],
    ['bad browser', { ...MANIFEST, playwright: { version: '1.66.1', browsers: ['../chromium'] } }],
    ['null', null],
  ])('rejects %s', (_n, m) => expect(() => parseManifest(m)).toThrow(/runtime manifest/));
  it('the pw package pins exact versions and forces one Playwright', () => {
    for (const v of Object.values(PW.dependencies)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    const lock = JSON.parse(readFileSync(path.join(repo, 'runtime/pw/package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string; integrity?: string; link?: boolean }> };
    const pw = Object.entries(lock.packages).filter(([k]) => /(^|\/)node_modules\/playwright(-core)?$/.test(k));
    expect(pw.map(([k, v]) => `${k}@${v.version}`).sort()).toEqual(['node_modules/playwright-core@1.66.1', 'node_modules/playwright@1.66.1']);
    expect(Object.entries(lock.packages).filter(([k, v]) => k && !v.integrity && !v.link)).toEqual([]);
  });
});

describe('RuntimeManager.status', () => {
  it('walks from not installed to ready', async () => {
    const { rm, calls } = setup();
    expect(await rm.status()).toMatchObject({ state: 'not-installed', runtimeVersion: '1', installedVersion: null, nodeVersion: 'v24.24.0' });
    expect(calls[0]?.slice(1)).toEqual(['--version']);

    put('runtime/current.json', { schemaVersion: 1, version: '0' });
    expect(await rm.status()).toMatchObject({ state: 'outdated', installedVersion: '0', problems: ['installed runtime 0, this app needs 1'] });

    put('runtime/current.json', { schemaVersion: 1, version: '1' });
    const s = await rm.status();
    expect(s.state).toBe('broken');
    expect(s.problems).toContain('@playwright/test missing');

    installPackages({ '@playwright/test': '1.65.0' });
    // Package problems are reported first; browsers are only checked once the packages are right.
    expect((await rm.status()).problems).toEqual(['@playwright/test is 1.65.0, pinned 1.66.1']);

    installPackages();
    expect((await rm.status()).problems).toEqual(['browser chromium r1260 not installed', 'browser chromium-headless-shell r1260 not installed', 'browser ffmpeg r1013 not installed']);
    put('runtime/ms-playwright/chromium-1260/INSTALLATION_COMPLETE');
    put('runtime/ms-playwright/chromium_headless_shell-1260/INSTALLATION_COMPLETE');
    put('runtime/ms-playwright/ffmpeg-1013/chrome'); // folder without the marker = interrupted install
    expect((await rm.status()).problems).toEqual(['browser ffmpeg r1013 not installed']);
    put('runtime/ms-playwright/ffmpeg-1013/INSTALLATION_COMPLETE');
    expect(await rm.status()).toEqual({ state: 'ready', runtimeVersion: '1', installedVersion: '1', nodeVersion: 'v24.24.0', problems: [] });
    const p = await rm.ensure();
    expect(p.pwDir).toBe(path.join(tmp, 'runtime', '1', 'pw'));
  });

  it('a wrong or missing bundled Node is "broken", never silently replaced by another node', async () => {
    const { rm } = setup('v22.1.0');
    expect(await rm.status()).toMatchObject({ state: 'broken', problems: ['bundled Node is v22.1.0, expected v24.24.0'] });
    rmSync(path.join(tmp, 'node/bin/node'));
    expect((await rm.status()).problems[0]).toMatch(/bundled Node not found/);
  });

  it('ensure() throws a typed error with the status', async () => {
    const { rm } = setup();
    const e = await rm.ensure().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RuntimeNotReadyError);
    expect((e as RuntimeNotReadyError).status.state).toBe('not-installed');
  });

  it('a current.json that is not a plain version is ignored', async () => {
    const { rm } = setup();
    for (const v of ['../../etc', 'a/b', '', 7]) {
      put('runtime/current.json', { version: v });
      expect(await rm.installedVersion()).toBeNull();
    }
    put('runtime/current.json', '{not json');
    expect(await rm.installedVersion()).toBeNull();
    await expect(rm.paths('../x')).rejects.toThrow(/bad runtime version/);
  });

  const vendored = path.join(repo, 'vendor/node', `${process.platform}-${process.arch}`);
  it.skipIf(!existsSync(vendored))('runs the real vendored Node with the runtime environment', async () => {
    put('tpl/manifest.json', MANIFEST);
    put('tpl/pw/package.json', PW);
    const rm = new RuntimeManager({ templateDir: path.join(tmp, 'tpl'), nodeDir: vendored, root: path.join(tmp, 'runtime') });
    expect(await rm.status()).toMatchObject({ state: 'not-installed', nodeVersion: 'v24.24.0' });
  });
});

describe('runtimeEnv', () => {
  const p = (nodeBinDir: string, browsersPath: string) => ({ nodeBinDir, browsersPath }) as RuntimePaths;

  it('POSIX: bundled Node first, then only system folders; nothing else from the app env', () => {
    const env = runtimeEnv(p('/rt/node/bin', '/rt/ms-playwright'), {
      HOME: '/Users/a', USER: 'a', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/x', PATH: '/opt/homebrew/bin:/usr/bin',
      NODE_OPTIONS: '--require /evil.js', npm_config_registry: 'http://evil', ELECTRON_RUN_AS_NODE: '1', ANTHROPIC_API_KEY: 'sk-x', JIRA_TOKEN: 't',
    }, 'darwin');
    expect(env).toEqual({
      HOME: '/Users/a', USER: 'a', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/x',
      PATH: '/rt/node/bin:/usr/bin:/bin:/usr/sbin:/sbin', PLAYWRIGHT_BROWSERS_PATH: '/rt/ms-playwright',
      NO_UPDATE_NOTIFIER: '1', npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false',
    });
  });

  it('Windows: case-insensitive lookups, Path with the bundled Node and System32', () => {
    const env = runtimeEnv(p('C:\\Users\\a\\AppData\\Roaming\\QA Workbench\\node', 'C:\\rt\\ms-playwright'), {
      SYSTEMROOT: 'C:\\Windows', userprofile: 'C:\\Users\\a', TEMP: 'C:\\Temp', Path: 'C:\\nvm;C:\\Windows', NODE_OPTIONS: '-r x',
    }, 'win32');
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.USERPROFILE).toBe('C:\\Users\\a');
    expect(env.Path).toBe('C:\\Users\\a\\AppData\\Roaming\\QA Workbench\\node;C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32\\WindowsPowerShell\\v1.0');
    expect(env.PATH).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe('C:\\rt\\ms-playwright');
  });

  it('Windows paths for the bundled Node', async () => {
    const rm = new RuntimeManager({ templateDir: path.join(repo, 'runtime'), nodeDir: 'C:\\app\\resources\\node', root: 'C:\\u\\runtime', platform: 'win32' });
    const ps = await rm.paths();
    expect([ps.node, ps.npmCli, ps.nodeBinDir, ps.pwDir]).toEqual([
      'C:\\app\\resources\\node\\node.exe', 'C:\\app\\resources\\node\\node_modules\\npm\\bin\\npm-cli.js', 'C:\\app\\resources\\node', 'C:\\u\\runtime\\1\\pw',
    ]);
  });
});
