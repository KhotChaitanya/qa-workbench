import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { JobRunner, projectLock } from '../jobs/jobRunner';
import { checkRepoUrl, gitEnv, parseNameStatus, remoteFailure, SOURCE_SYNC_JOB, SourceSync, unquoteGitPath } from './sourceSync';

const URL = 'https://git.test/demo.git';
const APP = {
  schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web'],
  web: {
    baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com'],
    loginType: 'password', roles: ['viewer'], loginCheckUrl: 'https://staging.demo.example.com/me', loggedInSelector: '#avatar', exploreRole: 'viewer',
  },
  source: { repoUrl: URL, branch: 'develop' },
};

let tmp: string;
let root: string;
let bare: string;
let up: string;
let env: NodeJS.ProcessEnv;
let jobs: JobRunner;
let changed: string[];

/** git for the test's own upstream work (commits, pushes), with the test's global config. */
const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' }).trim();
async function commit(files: Record<string, string | null>, msg = 'change') {
  for (const [f, c] of Object.entries(files)) {
    const p = path.join(up, f);
    if (c === null) await fs.rm(p);
    else {
      await fs.mkdir(path.dirname(p), { recursive: true });
      await fs.writeFile(p, c);
    }
  }
  g(up, 'add', '-A');
  g(up, 'commit', '-q', '-m', msg);
  g(up, 'push', '-q', 'origin', 'develop');
  return g(up, 'rev-parse', 'HEAD');
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-src-')));
  root = path.join(tmp, 'data');
  bare = path.join(tmp, 'remote.git');
  up = path.join(tmp, 'upstream');
  await fs.mkdir(root);
  const home = path.join(tmp, 'home');
  await fs.mkdir(home);
  const cfg = path.join(home, '.gitconfig');
  await fs.writeFile(cfg, `[user]\n\tname = Upstream Dev\n\temail = dev@example.test\n[init]\n\tdefaultBranch = develop\n[url "${bare}"]\n\tinsteadOf = ${URL}\n`);
  env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: cfg, SECRET_TOKEN: 'must-not-reach-git' };
  g(tmp, 'init', '-q', '--bare', '-b', 'develop', bare);
  g(tmp, 'clone', '-q', URL, up);
  g(up, 'checkout', '-q', '-b', 'develop');
  await commit({ 'README.md': '# Demo\n', 'src/app.ts': 'export const a = 1;\n' }, 'initial');
  changed = [];
  const s = new FileStore(root);
  await s.writeData('workbench', 'workbench.yaml', { schemaVersion: 1, qaIdentity: { name: 'QA', code: 'QA01' } });
  await s.writeData('app', 'apps/demo/app.yaml', APP as never);
  jobs = new JobRunner();
});
afterEach(async () => {
  await jobs.shutdown();
  await fs.rm(tmp, { recursive: true, force: true });
});

function svc() {
  const s = new SourceSync(() => new FileStore(root), jobs, new ProjectQueue(), (x) => void changed.push(x), { env, now: () => new Date('2026-12-22T10:00:00Z') });
  if (!jobs['defs'].has(SOURCE_SYNC_JOB)) jobs.register(SOURCE_SYNC_JOB, s.job());
  return s;
}
async function pull(s: SourceSync, reclone = false) {
  const id = await s.start('demo', reclone);
  return jobs.wait(id);
}
const src = (...p: string[]) => path.join(root, 'apps/demo/source', ...p);
const records = () => new FileStore(root).readData('sourceSync', 'apps/demo/knowledge/source-sync.yaml');
const app = () => new FileStore(root).readData('app', 'apps/demo/app.yaml');
const projectEntries = async () => (await fs.readdir(path.join(root, 'apps/demo'))).sort();

describe('first pull and updates (FR-04 AC1, AC4)', () => {
  it('clones the branch, records the commit in app.yaml and every file as added', async () => {
    const s = svc();
    const head = g(up, 'rev-parse', 'HEAD');
    const j = await pull(s);
    expect(j).toMatchObject({ status: 'succeeded', locks: [projectLock('demo')], result: { kind: 'clone', from: null, to: head, changeCount: 2, upToDate: false } });
    expect(await fs.readFile(src('src/app.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect((await app()).source).toEqual({ repoUrl: URL, branch: 'develop', lastCommit: head });
    expect((await records()).syncs).toEqual([
      { at: '2026-12-22T10:00:00.000Z', kind: 'clone', repoUrl: URL, branch: 'develop', to: head, changeCount: 2, truncated: false, changes: [{ status: 'added', path: 'README.md' }, { status: 'added', path: 'src/app.ts' }] },
    ]);
    expect(await projectEntries()).toEqual(['app.yaml', 'knowledge', 'source']); // no temporary clone left
    expect(changed).toEqual(['demo']);
  });

  it('a second pull without new commits is up to date; new commits are fast-forwarded and listed', async () => {
    const s = svc();
    await pull(s);
    const first = g(up, 'rev-parse', 'HEAD');
    expect((await pull(s)).result).toEqual({ kind: 'update', from: first, to: first, changeCount: 0, upToDate: true });
    const next = await commit({ 'src/app.ts': 'export const a = 2;\n', 'README.md': null, 'docs/new file é.md': 'x', 'odd\tname.txt': 'tab' });
    const j = await pull(s);
    expect(j.result).toEqual({ kind: 'update', from: first, to: next, changeCount: 4, upToDate: false });
    const last = (await records()).syncs.at(-1);
    expect(last?.changes).toEqual([
      { status: 'deleted', path: 'README.md' },
      { status: 'added', path: 'docs/new file é.md' },
      { status: 'added', path: 'odd\tname.txt' },
      { status: 'modified', path: 'src/app.ts' },
    ]);
    expect(await fs.readFile(src('src/app.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect((await app()).source?.lastCommit).toBe(next);
  });

  it('keeps the last 20 pulls', async () => {
    const s = svc();
    for (let i = 0; i < 22; i++) await pull(s);
    const r = (await records()).syncs;
    expect(r).toHaveLength(20);
    expect(r.every((x) => x.kind === 'update')).toBe(true); // the first clone dropped out
  });

  it('repository hooks never run', async () => {
    const s = svc();
    await pull(s);
    const marker = path.join(tmp, 'hook-ran');
    await fs.writeFile(src('.git/hooks/post-merge'), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    await commit({ 'b.txt': 'b' });
    expect((await pull(s)).status).toBe('succeeded');
    await expect(fs.access(marker)).rejects.toThrow();
  });

  it('git gets an allow-listed environment', () => {
    const e = gitEnv({ PATH: '/custom/bin:/usr/bin', HOME: '/h', SECRET_TOKEN: 'x', ELECTRON_RUN_AS_NODE: '1', LC_ALL: 'de_DE', HTTPS_PROXY: 'http://proxy:8080', SSH_AUTH_SOCK: '/tmp/agent' }, 'darwin');
    expect(e).toEqual({
      PATH: '/custom/bin:/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin', HOME: '/h', HTTPS_PROXY: 'http://proxy:8080', SSH_AUTH_SOCK: '/tmp/agent',
      GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_MESSAGES: 'C', LANGUAGE: 'C',
    });
    const w = gitEnv({ path: 'C:\\Git\\cmd', userprofile: 'C:\\Users\\qa', SECRET: 'x' }, 'win32');
    expect(w).toMatchObject({ Path: 'C:\\Git\\cmd', USERPROFILE: 'C:\\Users\\qa', GIT_TERMINAL_PROMPT: '0' });
    expect(w).not.toHaveProperty('SECRET');
  });
});

describe('stops that change nothing (FR-04 edge cases)', () => {
  it('local modifications and untracked files are reported, nothing is discarded; Re-clone is suggested', async () => {
    const s = svc();
    await pull(s);
    await commit({ 'c.txt': 'c' });
    await fs.writeFile(src('src/app.ts'), 'local edit');
    await fs.writeFile(src('notes.txt'), 'mine');
    const j = await pull(s);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/source\/ has 2 local change\(s\) \(src\/app\.ts, notes\.txt\)\. Nothing was discarded/);
    expect(await fs.readFile(src('src/app.ts'), 'utf8')).toBe('local edit');
    await expect(fs.access(src('c.txt'))).rejects.toThrow();
    expect(await s.status('demo')).toMatchObject({ recloneSuggested: true, job: { status: 'failed' } });
    expect((await records()).syncs).toHaveLength(1);
  });

  it('a local commit stops the pull', async () => {
    const s = svc();
    await pull(s);
    g(src(), 'commit', '-q', '--allow-empty', '-m', 'local');
    expect((await pull(s)).error).toMatch(/1 local commit\(s\)/);
  });

  it('rewritten history stops the pull; Re-clone replaces source/ and lists every file again', async () => {
    const s = svc();
    await pull(s);
    await commit({ 'x.txt': 'x' });
    await pull(s);
    const old = g(up, 'rev-parse', 'HEAD');
    g(up, 'reset', '-q', '--hard', 'HEAD~1');
    await fs.writeFile(path.join(up, 'y.txt'), 'y');
    g(up, 'add', '-A');
    g(up, 'commit', '-q', '-m', 'rewrite');
    g(up, 'push', '-q', '-f', 'origin', 'develop');
    const j = await pull(s);
    expect(j.error).toMatch(/history of "develop" was rewritten/);
    expect(await fs.readFile(src('x.txt'), 'utf8')).toBe('x'); // unchanged
    expect((await app()).source?.lastCommit).toBe(old);
    const r = await pull(s, true);
    // A local "remote" still holds the unreachable old commit, so the re-clone can compare with it.
    expect(r.result).toMatchObject({ kind: 'reclone', from: old, changeCount: 2 });
    expect((await records()).syncs.at(-1)?.changes).toEqual([{ status: 'deleted', path: 'x.txt' }, { status: 'added', path: 'y.txt' }]);
    await expect(fs.access(src('x.txt'))).rejects.toThrow();
    expect(await fs.readFile(src('y.txt'), 'utf8')).toBe('y');
    expect(await projectEntries()).toEqual(['app.yaml', 'knowledge', 'source']);
    expect((await s.status('demo')).recloneSuggested).toBe(false);
  });

  it('re-clone without the recorded commit in the new history lists every file as added', async () => {
    const s = svc();
    await pull(s);
    await new FileStore(root).writeData('app', 'apps/demo/app.yaml', { ...APP, source: { ...APP.source, lastCommit: 'f'.repeat(40) } } as never);
    expect((await pull(s, true)).result).toMatchObject({ kind: 'reclone', from: null, changeCount: 2 });
    expect((await records()).syncs.at(-1)).not.toHaveProperty('from');
  });

  it('re-clone compares with the recorded commit when it still exists', async () => {
    const s = svc();
    await pull(s);
    const before = g(up, 'rev-parse', 'HEAD');
    await commit({ 'n.txt': 'n' });
    expect((await pull(s, true)).result).toMatchObject({ kind: 'reclone', from: before, changeCount: 1 });
    expect((await records()).syncs.at(-1)?.changes).toEqual([{ status: 'added', path: 'n.txt' }]);
  });

  it('another branch or repository in the settings stops the pull and suggests Re-clone', async () => {
    const s = svc();
    await pull(s);
    const st = new FileStore(root);
    await st.writeData('app', 'apps/demo/app.yaml', { ...APP, source: { repoUrl: URL, branch: 'main' } } as never);
    expect((await pull(s)).error).toMatch(/on branch "develop", but the project uses "main"/);
    await st.writeData('app', 'apps/demo/app.yaml', { ...APP, source: { repoUrl: 'https://git.test/other.git', branch: 'develop' } } as never);
    expect((await pull(s)).error).toMatch(/checkout of https:\/\/git\.test\/demo\.git, but the project uses https:\/\/git\.test\/other\.git/);
    expect((await s.status('demo')).recloneSuggested).toBe(true);
  });

  it('source/ that is not its own checkout (or a link) is refused', async () => {
    const s = svc();
    await fs.mkdir(src(), { recursive: true });
    await fs.writeFile(src('stray.txt'), 'x');
    // Not a clone: an existing folder without .git (the data folder may even be inside another repository).
    expect((await pull(s)).error).toMatch(/not a git checkout/);
    await fs.rm(src(), { recursive: true });
    await fs.symlink(tmp, src());
    expect((await pull(s)).error).toMatch(/is a link/);
  });

  it('a data folder inside another git repository: source/ without its own .git is refused, not treated as that repository', async () => {
    const s = svc();
    g(root, 'init', '-q');
    await fs.mkdir(src(), { recursive: true });
    await fs.writeFile(src('stray.txt'), 'x');
    const j = await pull(s);
    expect(j.error).toMatch(/source\/ is not a git checkout/);
    expect((await s.status('demo')).recloneSuggested).toBe(true);
  });

  it('a failure after the clone removes the temporary clone and leaves source/ as it was', async () => {
    const failing = () => {
      const st = new FileStore(root);
      st.renameDir = async () => {
        throw new Error('disk busy');
      };
      return st;
    };
    const s = new SourceSync(failing, jobs, new ProjectQueue(), undefined, { env });
    jobs.register(SOURCE_SYNC_JOB, s.job());
    const j = await jobs.wait(await s.start('demo', false));
    expect(j.error).toMatch(/disk busy/);
    expect(await projectEntries()).toEqual(['app.yaml']);
  });

  it('a missing branch or repository is explained; nothing is left behind', async () => {
    const s = svc();
    const st = new FileStore(root);
    await st.writeData('app', 'apps/demo/app.yaml', { ...APP, source: { repoUrl: URL, branch: 'nope' } } as never);
    expect((await pull(s)).error).toMatch(/branch "nope" does not exist/);
    await st.writeData('app', 'apps/demo/app.yaml', { ...APP, source: { repoUrl: 'https://git.test/missing.git', branch: 'develop' } } as never);
    // insteadOf does not map this URL: git tries the network host, which does not exist.
    const j = await pull(s);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/Cannot reach|Repository not found|sign-in/);
    expect(await projectEntries()).toEqual(['app.yaml']);
  });

  it('a damaged source-sync.yaml stops the pull before git runs and is not overwritten', async () => {
    const s = svc();
    await fs.mkdir(path.join(root, 'apps/demo/knowledge'));
    await fs.writeFile(path.join(root, 'apps/demo/knowledge/source-sync.yaml'), 'syncs: [broken');
    expect((await pull(s)).error).toMatch(/source-sync\.yaml cannot be used/);
    await expect(fs.access(src())).rejects.toThrow();
    expect(await fs.readFile(path.join(root, 'apps/demo/knowledge/source-sync.yaml'), 'utf8')).toBe('syncs: [broken');
  });
});

describe('starting a pull', () => {
  it('needs a configured repository without credentials in the URL', async () => {
    const s = svc();
    const st = new FileStore(root);
    const { source: _s, ...noSource } = APP;
    void _s;
    await st.writeData('app', 'apps/demo/app.yaml', noSource as never);
    await expect(s.start('demo', false)).rejects.toThrow(/No source repository is configured/);
    await st.writeData('app', 'apps/demo/app.yaml', { ...APP, source: { repoUrl: 'https://qa:token123@git.test/demo.git', branch: 'develop' } } as never);
    await expect(s.start('demo', false)).rejects.toThrow(/contains a user name or password/);
    await expect(s.start('other', false)).rejects.toThrow(/No project "other"/);
    expect(jobs.list()).toEqual([]);
  });

  it('a second start while one is queued or running returns the same job', async () => {
    const s = svc();
    const a = await s.start('demo', false);
    const b = await s.start('demo', false);
    expect(b).toBe(a);
    await jobs.wait(a);
    expect(await s.start('demo', false)).not.toBe(a);
  });

  it('waits for an AI job of the same project (shared project lock)', async () => {
    const s = svc();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    jobs.register('ai.fake', { locks: (p) => [projectLock(p ?? '')], writesData: false, run: () => held });
    const ai = jobs.submit('ai.fake', 'demo');
    const id = await s.start('demo', false);
    await new Promise((r) => setTimeout(r, 100));
    expect(jobs.get(id)?.status).toBe('queued');
    expect((await s.status('demo')).job?.status).toBe('queued');
    release();
    await jobs.wait(ai);
    expect((await jobs.wait(id)).status).toBe('succeeded');
  });

  it('status before any pull', async () => {
    expect(await svc().status('demo')).toEqual({ configured: { repoUrl: URL, branch: 'develop' }, present: false, lastCommit: null, lastSync: null, recordError: null, job: null, recloneSuggested: false });
  });
});

describe('helpers', () => {
  it('checkRepoUrl', () => {
    expect(() => checkRepoUrl('https://github.com/a/b.git')).not.toThrow();
    expect(() => checkRepoUrl('git@github.com:a/b.git')).not.toThrow();
    expect(() => checkRepoUrl('ssh://git@github.com/a/b.git')).not.toThrow();
    expect(() => checkRepoUrl('https://x-access-token:abc@github.com/a/b.git')).toThrow();
    expect(() => checkRepoUrl('https://user@dev.azure.com/org/p/_git/r')).toThrow();
  });

  it('parseNameStatus and unquoteGitPath', () => {
    expect(parseNameStatus(['M\tsrc/a.ts', 'A\t"odd\\tname.txt"', 'D\t"caf\\303\\251.md"', 'T\tlink', 'X\tweird', 'garbage'])).toEqual([
      { status: 'modified', path: 'src/a.ts' },
      { status: 'added', path: 'odd\tname.txt' },
      { status: 'deleted', path: 'café.md' },
      { status: 'type-changed', path: 'link' },
    ]);
    expect(unquoteGitPath('"say \\"hi\\" \\\\ ok"')).toBe('say "hi" \\ ok');
    expect(unquoteGitPath('plain')).toBe('plain');
  });

  it('remoteFailure recognises sign-in, access, network and branch problems', () => {
    const u = 'https://github.com/a/b.git';
    expect(remoteFailure(["fatal: could not read Username for 'https://github.com': terminal prompts disabled"], u, 'main')).toMatch(/^Git sign-in needed for https:\/\/github\.com\/a\/b\.git/);
    expect(remoteFailure(['git@github.com: Permission denied (publickey).'], u, 'main')).toMatch(/sign-in needed/);
    expect(remoteFailure(['remote: Repository not found.'], u, 'main')).toMatch(/Repository not found, or you have no access/);
    expect(remoteFailure(["fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com"], u, 'main')).toMatch(/Cannot reach/);
    expect(remoteFailure(['warning: Could not find remote branch x to clone.', 'fatal: Remote branch x not found in upstream origin'], u, 'x')).toMatch(/branch "x" does not exist/);
    expect(remoteFailure(['something else'], u, 'main')).toBeNull();
  });
});
