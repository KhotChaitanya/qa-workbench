import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_EXCLUDES, effectiveExcludes, excludeListProblems, excludeMatcher, excludePatternProblem, FIXED_EXCLUDES, sparseLines } from './sourceExcludes';

describe('pattern rules', () => {
  it('accepts the defaults and the agent configuration', () => {
    for (const p of [...DEFAULT_EXCLUDES, ...FIXED_EXCLUDES, '/top.txt', 'config/prod.yml', 'a?c', 'build/', 'x@y+z~-1']) expect(excludePatternProblem(p)).toBeNull();
  });
  it('refuses what git could read differently, or what excludes everything', () => {
    expect(excludePatternProblem('')).toBe('is empty');
    expect(excludePatternProblem('x'.repeat(101))).toMatch(/longer than 100/);
    expect(excludePatternProblem('**/x')).toMatch(/"\*\*"/);
    for (const p of ['!x', '#x', 'a b', 'a\\b', '[ab]', 'a//b', '//', 'x\n', '\tx']) expect(excludePatternProblem(p), p).toMatch(/may contain only/);
    for (const p of ['*', '/*', '*/', '?*', '*/*']) expect(excludePatternProblem(p), p).toBe('would exclude every file');
    expect(excludeListProblems(['ok', '!no'])).toEqual(['line 2 "!no" may contain only letters, digits, . _ - @ + ~, the wildcards * and ?, and / between names (no spaces, no leading "!")']);
    expect(excludeListProblems(Array.from({ length: 51 }, (_, i) => `f${i}`))).toEqual(['at most 50 patterns']);
  });
  it('agent configuration comes first and is never repeated; sparse lines include everything, then exclude', () => {
    expect(effectiveExcludes(['.env*', 'CLAUDE.md'])).toEqual(['.claude/', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', '.env*']);
    expect(sparseLines(['.env*', '.claude/'])).toEqual(['/*', '!.env*', '!.claude/']);
  });
});

describe('excludeMatcher', () => {
  const m = excludeMatcher([...FIXED_EXCLUDES, ...DEFAULT_EXCLUDES, 'config/prod.yml', '/top.txt', 'build/', 'a?c.txt'], false);
  it.each([
    ['.env', '.env*'], ['deep/er/.env.local', '.env*'], ['k/server.pem', '*.pem'], ['secrets.d/inner/x.txt', 'secrets.*'], ['cfg/secrets.yml', 'secrets.*'],
    ['.claude/settings.json', '.claude/'], ['sub/.claude/a', '.claude/'], ['docs/CLAUDE.md', 'CLAUDE.md'], ['config/prod.yml', 'config/prod.yml'],
    ['top.txt', '/top.txt'], ['build/out.js', 'build/'], ['x/build/out.js', 'build/'], ['abc.txt', 'a?c.txt'], ['credentials-prod.json', 'credentials*.json'],
  ])('%s is excluded by %s', (p, by) => expect(m(p)).toBe(by));
  it.each(['x.env', 'envfile', 'src/credentials/x.json', 'sub/config/prod.yml', 'sub/top.txt', 'build', '.claude', 'a/c.txt', 'abbc.txt', 'README.md'])('%s is kept', (p) => expect(m(p)).toBeNull());
  it('case follows core.ignorecase', () => {
    expect(m('KEYS/SERVER.PEM')).toBeNull();
    expect(excludeMatcher(['*.pem', '.claude/'], true)('KEYS/SERVER.PEM')).toBe('*.pem');
    expect(excludeMatcher(['*.pem', '.claude/'], true)('x/.Claude/a')).toBe('.claude/');
  });
});

// The matcher must agree with git itself: same patterns, same paths, compare with git's skip-worktree flags.
describe('excludeMatcher agrees with git sparse checkout', () => {
  const PATHS = [
    'README.md', '.env', '.env.local', 'a/.env.prod', 'a/.ENV', 'x.env', 'envfile', 'config/secrets.yml', 'secrets.d/x.txt', 'Secrets.txt', 'k/server.pem', 'k/Server.PEM2',
    'a.key', 'keyring/x', '.claude/settings.json', 'sub/.claude/a', 'sub/.claudex/a', 'CLAUDE.md', 'docs/CLAUDE.md', 'docs/claude.md', 'CLAUDE.local.md', '.mcp.json',
    'id_rsa.pub', 'credentials.json', 'credentials-prod.json', 'src/credentials/x.json', '.npmrc', 'main.tfvars', 'config/prod.yml', 'other/config/prod.yml',
    'top.txt', 'sub/top.txt', 'build/out.js', 'x/build/y.js', 'buildx/y.js', 'abc.txt', 'aXc.txt', 'abbc.txt', 'z/abc.txt', 'store.keystore', 'my.jks', 'c.p12', 'c.pfx',
  ];
  const PATTERNS = [...FIXED_EXCLUDES, ...DEFAULT_EXCLUDES, 'config/prod.yml', '/top.txt', 'build/', 'a?c.txt'];
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' } });

  it.each([true, false])('core.ignorecase=%s', (ignoreCase) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qawb-sparse-'));
    try {
      git(dir, 'init', '-q');
      git(dir, 'config', 'core.ignorecase', String(ignoreCase));
      // Paths are added to the index directly, so names differing only in case need no case-sensitive disk.
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: 'x', encoding: 'utf8' }).trim();
      execFileSync('git', ['update-index', '--index-info'], { cwd: dir, input: PATHS.map((p) => `100644 ${blob}\t${p}`).join('\n') + '\n' });
      git(dir, 'commit', '-q', '-m', 'all');
      git(dir, 'sparse-checkout', 'set', '--no-cone', ...sparseLines(PATTERNS));
      const fromGit = new Map(git(dir, '-c', 'core.quotePath=false', 'ls-files', '-t').split('\n').filter(Boolean).map((l) => [l.slice(2), l.startsWith('S ')]));
      const match = excludeMatcher(PATTERNS, ignoreCase);
      const disagree = PATHS.filter((p) => fromGit.get(p) !== (match(p) !== null)).map((p) => `${p}: git ${fromGit.get(p) ? 'excludes' : 'keeps'}`);
      expect(disagree).toEqual([]);
      expect([...fromGit.values()].filter(Boolean).length).toBeGreaterThan(20);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
