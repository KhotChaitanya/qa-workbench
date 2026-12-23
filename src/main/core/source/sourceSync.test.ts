import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { JobRunner, projectLock } from '../jobs/jobRunner';
import { checkRepoUrl, compareBaselines, gitEnv, gitVersion, parseNameStatus, remoteFailure, SOURCE_SYNC_JOB, SourceSync, unquoteGitPath, type SourceBaseline } from './sourceSync';
import { writableFiles } from './readOnly';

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
  }, 30_000);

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
    await fs.chmod(src('src/app.ts'), 0o644); // the files are read-only; editing one means unlocking it first
    await fs.writeFile(src('src/app.ts'), 'local edit');
    await fs.writeFile(src('notes.txt'), 'mine');
    const j = await pull(s);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/source\/ has 2 local change\(s\) \(src\/app\.ts, notes\.txt\)\. Nothing was discarded/);
    expect(await fs.readFile(src('src/app.ts'), 'utf8')).toBe('local edit');
    expect((await fs.stat(src('src/app.ts'))).mode & 0o222).toBe(0); // read-only again after the stop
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

describe('excluded files: sparse checkout (FR-04 AC3a, F1-05b)', () => {
  const SECRETS = {
    '.env': 'TOKEN=1', 'app/.env.prod': 'TOKEN=2', 'config/secrets.yml': 's', 'secrets.d/x.txt': 's', 'keys/server.pem': 'k', 'id_rsa': 'k',
    'credentials.json': 'c', 'infra/main.tfvars': 'v', '.npmrc': '//r/:_authToken=x',
    'Deploy/Prod.PEM': 'k', // matched case-insensitively, as git does on macOS and Windows
    '.claude/settings.json': '{}', 'docs/CLAUDE.md': 'agent', 'CLAUDE.md': 'agent', 'CLAUDE.local.md': 'agent', '.mcp.json': '{}',
  };
  const files = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    const walk = async (d: string, rel: string) => {
      for (const e of await fs.readdir(d, { withFileTypes: true })) {
        if (e.name === '.git') continue;
        if (e.isDirectory()) await walk(path.join(d, e.name), `${rel}${e.name}/`);
        else out.push(`${rel}${e.name}`);
      }
    };
    await walk(dir, '');
    return out.sort();
  };
  const saveList = async (s: SourceSync, patterns: string[]) => {
    const cur = await s.excludes();
    return s.saveExcludes(patterns, cur.hash);
  };

  it('a first clone never writes secret files or agent configuration; the change list leaves them out', async () => {
    await commit(SECRETS, 'with secrets');
    const s = svc();
    const j = await pull(s);
    expect(j.status).toBe('succeeded');
    expect(await files(src())).toEqual(['README.md', 'src/app.ts']);
    expect((await records()).syncs.at(-1)?.changes.map((c) => c.path)).toEqual(['README.md', 'src/app.ts']);
    expect(j.result).toMatchObject({ changeCount: 2 });
    expect(g(src(), 'status', '--porcelain')).toBe('');
    // Excluded files stay in the index as skip-worktree (git knows them; they are just not on disk).
    expect(g(src(), 'ls-files', '-t', '.env')).toBe('S .env');
  });

  it('a pull keeps new secret files of the fast-forward off the disk and out of the change list', async () => {
    const s = svc();
    await pull(s);
    await commit({ '.env.staging': 'T=1', 'src/app.ts': 'export const a = 2;\n', '.claude/agents/x.md': 'a', 'web/CLAUDE.md': 'a' });
    const j = await pull(s);
    expect(j.result).toMatchObject({ kind: 'update', changeCount: 1 });
    expect((await records()).syncs.at(-1)?.changes).toEqual([{ status: 'modified', path: 'src/app.ts' }]);
    expect(await files(src())).toEqual(['README.md', 'src/app.ts']);
  });

  it('a checkout made before F1-05b (every file on disk) is cleaned on the next pull', async () => {
    await commit(SECRETS, 'with secrets');
    await fs.mkdir(path.join(root, 'apps/demo'), { recursive: true });
    g(path.join(root, 'apps/demo'), 'clone', '-q', '--single-branch', '--branch=develop', URL, 'source');
    expect(await files(src())).toContain('.env');
    const j = await pull(svc());
    expect(j.status).toBe('succeeded');
    expect(await files(src())).toEqual(['README.md', 'src/app.ts']);
    expect(g(src(), 'status', '--porcelain')).toBe('');
  });

  it('an edited list applies on the next pull; agent configuration stays excluded whatever the list says', async () => {
    await commit({ ...SECRETS, 'config/app.yml': 'a: 1' }, 'with secrets');
    const s = svc();
    await pull(s);
    expect(await saveList(s, ['*.yml', '.claude/', 'CLAUDE.md'])).toEqual({ ok: true, hash: expect.any(String) });
    expect((await s.excludes()).patterns).toEqual(['*.yml']); // fixed entries are not stored
    expect((await pull(s)).error).toBeNull();
    expect(await files(src())).toEqual(['.env', '.npmrc', 'Deploy/Prod.PEM', 'README.md', 'app/.env.prod', 'credentials.json', 'id_rsa', 'infra/main.tfvars', 'keys/server.pem', 'secrets.d/x.txt', 'src/app.ts']);
    // An empty list still keeps the agent configuration out.
    await saveList(s, []);
    await pull(s);
    const now = await files(src());
    expect(now).toContain('config/app.yml');
    expect(now.filter((f) => /claude|mcp/i.test(f))).toEqual([]);
  });

  it('the list: defaults, validation, and a stale editor is refused', async () => {
    const s = svc();
    const cur = await s.excludes();
    expect(cur).toMatchObject({ patterns: [...cur.defaults], fixed: ['.claude/', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json'] });
    expect(cur.defaults).toContain('.env*');
    expect(await s.saveExcludes(['ok.txt', '!x', 'a b', '**/x', '*', '/'], cur.hash)).toEqual({ ok: false, errors: [expect.stringMatching(/^line 2 "!x"/), expect.stringMatching(/^line 3 "a b"/), expect.stringMatching(/^line 4 "\*\*\/x" uses "\*\*"/), expect.stringMatching(/^line 5 "\*" would exclude every file/), expect.stringMatching(/^line 6/)] });
    expect(await s.saveExcludes([' x.txt ', 'x.txt', ''], cur.hash)).toMatchObject({ ok: true });
    expect((await s.excludes()).patterns).toEqual(['x.txt']);
    await expect(s.saveExcludes(['y'], cur.hash)).rejects.toThrow(/was changed since it was opened/);
    expect((await new FileStore(root).readData('workbench', 'workbench.yaml')).qaIdentity).toEqual({ name: 'QA', code: 'QA01' });
  });

  it('a damaged workbench.yaml stops the pull before git runs (the exclusions are unknown)', async () => {
    await fs.writeFile(path.join(root, 'workbench.yaml'), 'schemaVersion: 1\nqaIdentity: {name: QA, code: QA01}\nsourceExcludes: ["!bad"]\n');
    const j = await pull(svc());
    expect(j.error).toMatch(/workbench\.yaml cannot be used .* nothing was pulled/);
    expect(await projectEntries()).toEqual(['app.yaml']);
  });

  async function fakeGit(script: string): Promise<string> {
    const p = path.join(tmp, 'fake-git.sh');
    await fs.writeFile(p, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return p;
  }
  const realGit = () => execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();

  it('git older than 2.35 is refused with a clear message', async () => {
    const git = await fakeGit('echo "git version 2.30.1"');
    const s = new SourceSync(() => new FileStore(root), jobs, new ProjectQueue(), undefined, { env, git });
    jobs.register(SOURCE_SYNC_JOB, s.job());
    const j = await jobs.wait(await s.start('demo', false));
    expect(j.error).toBe('Git 2.35 or newer is needed (found: git version 2.30.1). Update Git, then pull again.');
    expect(gitVersion('git version 2.50.1 (Apple Git-155)')).toEqual([2, 50]);
    expect(gitVersion('git version 2.45.2.windows.1')).toEqual([2, 45]);
    expect(gitVersion('nonsense')).toBeNull();
  });

  it('the exclusions are in place before any file is written (clone --no-checkout, sparse set, then read-tree)', async () => {
    const logFile = path.join(tmp, 'git-calls.log');
    const git = await fakeGit(`echo "$*" >> "${logFile}"\nexec "${realGit()}" "$@"`);
    const s = new SourceSync(() => new FileStore(root), jobs, new ProjectQueue(), undefined, { env, git });
    jobs.register(SOURCE_SYNC_JOB, s.job());
    expect((await jobs.wait(await s.start('demo', false))).status).toBe('succeeded');
    const calls = (await fs.readFile(logFile, 'utf8')).split('\n').map((l) => l.replace(/^(-c \S+ )+/, ''));
    const at = (re: RegExp) => calls.findIndex((l) => re.test(l));
    expect(calls[at(/^clone /)]).toMatch(/^clone --no-checkout /);
    expect(at(/^clone /)).toBeLessThan(at(/^sparse-checkout set --no-cone \/\* !\.claude\/ /));
    expect(at(/^sparse-checkout set/)).toBeLessThan(at(/^read-tree -mu HEAD$/));
  });

  it('safety net: if git ever writes an excluded file, it is deleted and the pull fails (clone and update)', async () => {
    // A git whose sparse-checkout does nothing, so every file is checked out.
    const git = await fakeGit(`for a in "$@"; do [ "$a" = sparse-checkout ] && exit 0; done\nexec "${realGit()}" "$@"`);
    const bad = new JobRunner(); // its own runner: the normal service below registers on `jobs`
    const s = new SourceSync(() => new FileStore(root), bad, new ProjectQueue(), undefined, { env, git });
    bad.register(SOURCE_SYNC_JOB, s.job());
    await commit({ '.env': 'T=1', 'CLAUDE.md': 'a' });
    const j = await bad.wait(await s.start('demo', false));
    expect(j.error).toMatch(/^Git checked out 2 file\(s\) that should be excluded: (\.env \(\.env\*\)|CLAUDE\.md \(CLAUDE\.md\)), .*They were deleted; the pull stopped/);
    expect(await projectEntries()).toEqual(['app.yaml']); // the temporary clone is gone, no source/
    // Update path: a correct clone first, then the broken git.
    await pull(svc());
    g(src(), 'config', '--worktree', 'core.sparseCheckout', 'false'); // someone turned sparse off by hand (git keeps it in config.worktree)
    await commit({ '.env.new': 'T=2' });
    const k = await bad.wait(await s.start('demo', false));
    await bad.shutdown();
    expect(k.error).toMatch(/^Git checked out \d file\(s\) that should be excluded: /);
    expect((await files(src())).filter((f) => f.startsWith('.env') || f === 'CLAUDE.md')).toEqual([]);
    expect((await records()).syncs).toHaveLength(1); // not recorded as a pull
  });
});

describe('read-only files and the AI-job baseline (FR-04 AC3, F1-05c)', () => {
  const mode = async (p: string) => (await fs.lstat(p)).mode & 0o777;

  it('after a clone every file is read-only, .git stays writable, links are not followed, git sees no change', async () => {
    const outside = path.join(tmp, 'outside.txt');
    await fs.writeFile(outside, 'not ours', { mode: 0o644 });
    await fs.mkdir(path.join(up, 'bin'), { recursive: true });
    await fs.writeFile(path.join(up, 'bin/run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    await fs.symlink(outside, path.join(up, 'link-out'));
    g(up, 'add', '-A');
    g(up, 'commit', '-q', '-m', 'exec and link');
    g(up, 'push', '-q', 'origin', 'develop');
    expect((await pull(svc())).status).toBe('succeeded');
    expect(await writableFiles(src())).toEqual([]);
    expect(await mode(src('src/app.ts'))).toBe(0o444);
    expect(await mode(src('bin/run.sh'))).toBe(0o555); // execute bit kept
    expect((await fs.lstat(src('link-out'))).isSymbolicLink()).toBe(true);
    expect(await mode(outside)).toBe(0o644); // the link's target outside source/ is untouched
    expect((await mode(src('.git/config'))) & 0o200).toBe(0o200);
    expect(g(src(), 'status', '--porcelain')).toBe('');
  });

  it('a pull writes new and changed files, then makes them read-only again', async () => {
    const s = svc();
    await pull(s);
    await commit({ 'src/app.ts': 'export const a = 2;\n', 'src/new.ts': 'n' });
    expect((await pull(s)).result).toMatchObject({ changeCount: 2 });
    expect(await fs.readFile(src('src/app.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect(await writableFiles(src())).toEqual([]);
    expect(g(src(), 'status', '--porcelain')).toBe('');
  });

  it('a checkout made before F1-05c (writable files) becomes read-only at the next pull, even when up to date', async () => {
    await fs.mkdir(path.join(root, 'apps/demo'), { recursive: true });
    g(path.join(root, 'apps/demo'), 'clone', '-q', '--single-branch', '--branch=develop', URL, 'source');
    expect(await writableFiles(src())).toEqual(['README.md', 'src/app.ts']);
    expect((await pull(svc())).result).toMatchObject({ upToDate: true });
    expect(await writableFiles(src())).toEqual([]);
  });

  it('a failed pull (remote gone after the files were unlocked) still leaves every file read-only', async () => {
    const s = svc();
    await pull(s);
    await commit({ 'c.txt': 'c' });
    await fs.rename(bare, `${bare}.moved`);
    const j = await pull(s);
    expect(j.status).toBe('failed');
    expect(await writableFiles(src())).toEqual([]);
  });

  it('a re-clone replaces a read-only source/ and leaves no old copy', async () => {
    const s = svc();
    await pull(s);
    await commit({ 'c.txt': 'c' });
    expect((await pull(s, true)).result).toMatchObject({ kind: 'reclone' });
    expect(await projectEntries()).toEqual(['app.yaml', 'knowledge', 'source']);
    expect(await writableFiles(src())).toEqual([]);
  });

  async function baseline(s: SourceSync): Promise<SourceBaseline> {
    if (!jobs['defs'].has('test.baseline')) jobs.register('test.baseline', { locks: (p) => [projectLock(p ?? '')], writesData: false, run: (ctx) => s.baseline(ctx, 'demo') });
    const j = await jobs.wait(jobs.submit('test.baseline', 'demo', {}));
    if (j.status !== 'succeeded') throw new Error(j.error ?? j.status);
    return j.result as SourceBaseline;
  }

  it('baseline: unchanged source/ compares equal; edits, new files, ignored files, unlocking and commits are reported', async () => {
    const s = svc();
    expect(await baseline(s)).toMatchObject({ present: false, head: null, status: [], writable: [] });
    await commit({ '.gitignore': '*.log\n' });
    await pull(s);
    const indexBefore = await fs.readFile(src('.git/index')); // the pull's final chmod left git's stat cache stale on purpose
    const before = await baseline(s);
    expect(before).toMatchObject({ present: true, head: g(up, 'rev-parse', 'HEAD'), status: [], writable: [] });
    expect(compareBaselines(before, await baseline(s))).toEqual([]);

    await fs.writeFile(src('debug.log'), 'x'); // ignored by the repository's .gitignore: still reported
    expect(compareBaselines(before, await baseline(s))).toEqual(['source/ files changed: now !! debug.log', 'source/ files are writable: debug.log']);
    await fs.rm(src('debug.log'));
    expect(compareBaselines(before, await baseline(s))).toEqual([]);

    await fs.chmod(src('src/app.ts'), 0o644);
    expect(compareBaselines(before, await baseline(s))).toEqual(['source/ files are writable: src/app.ts']);
    await fs.writeFile(src('src/app.ts'), 'agent edit');
    await fs.writeFile(src('new.ts'), 'n');
    expect(compareBaselines(before, await baseline(s))).toEqual(['source/ files changed: now  M src/app.ts, ?? new.ts', 'source/ files are writable: new.ts, src/app.ts']);
    expect(await fs.readFile(src('.git/index'))).toEqual(indexBefore); // git status did not rewrite the index

    g(src(), 'commit', '-q', '-am', 'agent commit');
    const after = await baseline(s);
    expect(compareBaselines(before, after)[0]).toMatch(/^source\/ HEAD moved from [0-9a-f]{12} to [0-9a-f]{12}$/);
    await fs.rm(src(), { recursive: true, force: true });
    expect(compareBaselines(before, await baseline(s))).toContain('source/ was removed');
  });

  it('baseline refuses a source/ that is not its own checkout', async () => {
    const s = svc();
    g(root, 'init', '-q');
    await fs.mkdir(src(), { recursive: true });
    await expect(baseline(s)).rejects.toThrow(/source\/ is not a git checkout/);
  });
});
