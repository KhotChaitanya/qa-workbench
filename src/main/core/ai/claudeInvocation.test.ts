import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertBoundary, buildArgs, buildSettings, InvocationError, InvocationFiles, jobEnv, ruleAbs, TASK_PROMPT, type InvocationInput } from './claudeInvocation';

const MAC: InvocationInput = {
  platform: 'darwin',
  home: '/Users/qa',
  userData: '/Users/qa/Library/Application Support/QA Workbench',
  dataRoot: '/Users/qa/QA-Workbench',
  workspace: '/Users/qa/QA-Workbench/.jobs/job-1',
  jobId: 'job-1',
  maxTurns: 30,
  mode: 'restricted',
  settingsPath: '/Users/qa/Library/Application Support/QA Workbench/claude/job-1.settings.json',
};
const WIN: InvocationInput = {
  ...MAC,
  platform: 'win32',
  home: 'C:\\Users\\qa',
  userData: 'C:\\Users\\qa\\AppData\\Roaming\\QA Workbench',
  dataRoot: 'D:\\QA-Workbench',
  workspace: 'D:\\QA-Workbench\\.jobs\\job-1',
  settingsPath: 'C:\\Users\\qa\\AppData\\Roaming\\QA Workbench\\claude\\job-1.settings.json',
};

describe('ruleAbs', () => {
  it('absolute paths in permission-rule form', () => {
    expect(ruleAbs('/Users/qa/QA-Workbench/', 'darwin')).toBe('//Users/qa/QA-Workbench');
    expect(ruleAbs('/a/b/../c', 'linux')).toBe('//a/c');
    expect(ruleAbs('C:\\Users\\qa\\AppData', 'win32')).toBe('//c/Users/qa/AppData');
    expect(ruleAbs('D:\\', 'win32')).toBe('//d');
    for (const [p, pl] of [['relative/x', 'darwin'], ['\\\\server\\share\\x', 'win32'], ['C:relative', 'win32']] as const) expect(() => ruleAbs(p, pl), p).toThrow(InvocationError);
  });
});

describe('buildSettings (design §3.1)', () => {
  it('allows the workspace and out/ only; denies only the sensitive places; blocks bypass mode and outside writes', () => {
    const s = buildSettings(MAC);
    const ud = '//Users/qa/Library/Application Support/QA Workbench';
    expect(s).toEqual({
      permissions: {
        allow: ['Read(./**)', 'Edit(./out/**)'],
        deny: [
          `Read(${ud}/secrets/**)`,
          `Read(${ud}/auth/**)`,
          `Read(${ud}/run-secrets/**)`,
          `Read(${ud}/claude/**)`,
          'Read(//Users/qa/QA-Workbench/apps/*/accounts.yaml)',
          'Read(//Users/qa/QA-Workbench/apps/*/.approvals/**)',
          'Read(//Users/qa/QA-Workbench/runs/**)',
          'Read(//Users/qa/QA-Workbench/.jobs/*.json)',
          'Read(~/.ssh/**)',
          'Read(~/.aws/**)',
          'Read(~/.config/**)',
          'Read(~/.claude/**)',
          'Read(~/.gitconfig)',
          'Read(~/.git-credentials)',
          'Read(**/.env*)',
          'Read(**/*.pem)',
          'Read(**/*.key)',
          'Edit(//Users/qa/QA-Workbench/apps/**)',
          `Edit(${ud}/**)`,
        ],
        disableBypassPermissionsMode: 'disable',
        blockWritesOutsideWorkingDirectories: true,
      },
    });
    // No deny names .jobs/ as a folder: a deny would beat the workspace allow.
    expect(s.permissions.deny.filter((r) => r.includes('.jobs/**') || r.includes('.jobs)'))).toEqual([]);
  });

  it('Knowledge jobs: the source folder may be read but never changed; browser jobs: exact MCP tools allowed', () => {
    const s = buildSettings({ ...MAC, sourceDir: '/Users/qa/QA-Workbench/apps/shop/source', mcp: { configPath: '/x/mcp.json', allow: ['mcp__playwright__browser_click'], deny: ['mcp__playwright__browser_evaluate'] } });
    expect(s.permissions.deny).toContain('Edit(//Users/qa/QA-Workbench/apps/shop/source/**)');
    expect(s.permissions.deny.some((r) => r.startsWith('Read(//Users/qa/QA-Workbench/apps/shop'))).toBe(false);
    expect(s.permissions.allow).toEqual(['Read(./**)', 'Edit(./out/**)', 'mcp__playwright__browser_click']);
    expect(() => buildSettings({ ...MAC, mcp: { configPath: '/x', allow: ['Bash(*)'], deny: [] } })).toThrow(/Not an MCP tool name/);
  });

  it('Windows: drive paths in POSIX form', () => {
    const s = buildSettings(WIN);
    expect(s.permissions.deny).toContain('Read(//c/Users/qa/AppData/Roaming/QA Workbench/secrets/**)');
    expect(s.permissions.deny).toContain('Edit(//d/QA-Workbench/apps/**)');
  });

  it('refuses when a deny would cover the workspace or the source (data folder in a denied place)', () => {
    expect(() => buildSettings({ ...MAC, dataRoot: '/Users/qa/.config/qa', workspace: '/Users/qa/.config/qa/.jobs/job-1' })).toThrow(/job workspace is inside ~\/.config/);
    expect(() => buildSettings({ ...MAC, dataRoot: '/Users/qa/.Claude/data', workspace: '/Users/qa/.Claude/data/.jobs/job-1' })).toThrow(/inside ~\/.claude/); // macOS: case does not matter
    expect(() => buildSettings({ ...MAC, userData: '/Users/qa/QA-Workbench/ud', dataRoot: '/Users/qa/QA-Workbench/ud/data', workspace: '/Users/qa/QA-Workbench/ud/data/.jobs/job-1' })).toThrow(/job workspace is inside .*ud, which AI jobs may not change/);
    expect(() => buildSettings({ ...MAC, dataRoot: '/d', workspace: '/d/runs/.jobs/job-1' })).toThrow(/inside \/\/d\/runs/);
    expect(() => buildSettings({ ...WIN, userData: 'D:\\QA-Workbench', dataRoot: 'd:\\qa-workbench\\data', workspace: 'd:\\qa-workbench\\data\\.jobs\\job-1' })).toThrow(/may not change/);
    expect(() => buildSettings({ ...MAC, sourceDir: '/Users/qa/.aws/src' })).toThrow(/source folder is inside ~\/.aws/);
    // Linux paths are case-sensitive.
    expect(() => buildSettings({ ...MAC, platform: 'linux', home: '/home/qa', dataRoot: '/home/qa/.Config/x', workspace: '/home/qa/.Config/x/.jobs/job-1' })).not.toThrow();
  });

  it('refuses base paths with pattern characters', () => {
    for (const p of ['/Users/qa/QA [x]', '/Users/qa/QA*', '/Users/qa/a{b}', '/Users/qa/x!y', '/Users/qa/#1']) {
      expect(() => buildSettings({ ...MAC, dataRoot: p, workspace: `${p}/.jobs/job-1` }), p).toThrow(/read as patterns/);
    }
    expect(() => buildSettings({ ...MAC, home: '/Users/q?a' })).toThrow(/home path/);
    expect(() => buildSettings({ ...MAC, sourceDir: '/Users/qa/QA-Workbench/apps/[x]/source' })).toThrow(/source path/);
    expect(() => buildSettings({ ...WIN, dataRoot: 'D:\\QA [1]', workspace: 'D:\\QA [1]\\.jobs\\job-1' })).toThrow(/read as patterns/);
  });

  it('assertBoundary ignores narrow and pattern rules', () => {
    const s = buildSettings(MAC);
    expect(() => assertBoundary({ permissions: { ...s.permissions, deny: [...s.permissions.deny, 'Read(**/.jobs/**/secret)', 'Read(//Users/qa/QA-Workbench/.jobs/*/x/**)'] } }, MAC)).not.toThrow();
    expect(() => assertBoundary({ permissions: { ...s.permissions, deny: ['Read(//Users/qa/QA-Workbench/.jobs/**)'] } }, MAC)).toThrow(/job workspace is inside/);
    expect(() => assertBoundary({ permissions: { ...s.permissions, deny: ['Read(//Users/qa/QA-Workbench/.jobs/job-1/**)'] } }, MAC)).toThrow(/job workspace is inside/);
    expect(() => assertBoundary({ permissions: { ...s.permissions, deny: ['Read(//Users/qa/QA-Workbench/.jobs/job-10/**)'] } }, MAC)).not.toThrow();
    expect(() => assertBoundary({ permissions: { ...s.permissions, deny: ['Read(//Users/qa/QA-Workbench/.jobs/job/**)'] } }, MAC)).not.toThrow(); // a name prefix is not a parent folder
  });
});

describe('buildArgs (S-01 order)', () => {
  it('restricted text job', () => {
    expect(buildArgs(MAC)).toEqual([
      '-p', TASK_PROMPT, '--output-format', 'stream-json', '--verbose',
      '--tools', 'Read,Glob,Grep,Edit,Write',
      '--disallowedTools', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'NotebookEdit',
      '--permission-mode', 'dontAsk', '--disable-slash-commands', '--no-session-persistence',
      '--max-turns', '30', '--settings', MAC.settingsPath, '--strict-mcp-config', '--restricted',
    ]);
  });

  it('fallback, Knowledge source, browser MCP; the prompt is never after a variadic option', () => {
    const a = buildArgs({ ...MAC, mode: 'fallback', sourceDir: '/s rc', mcp: { configPath: '/m.json', allow: [], deny: ['mcp__playwright__browser_evaluate', 'mcp__playwright__browser_run_code_unsafe'] } });
    expect(a.slice(7, 15)).toEqual(['--disallowedTools', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'NotebookEdit', 'mcp__playwright__browser_evaluate', 'mcp__playwright__browser_run_code_unsafe']);
    expect(a.slice(-7)).toEqual(['--strict-mcp-config', '--mcp-config', '/m.json', '--add-dir', '/s rc', '--setting-sources', '']);
    expect(a.indexOf(TASK_PROMPT)).toBe(1);
    expect(a.filter((x) => x === '--restricted')).toEqual([]);
  });

  it('refuses bad turn counts, a relative settings path and non-MCP deny names', () => {
    for (const n of [0, -1, 1.5, 201, Number.NaN]) expect(() => buildArgs({ ...MAC, maxTurns: n }), String(n)).toThrow(/maxTurns/);
    expect(buildArgs({ ...MAC, maxTurns: 200 })).toContain('200');
    expect(() => buildArgs({ ...MAC, settingsPath: 'settings.json' })).toThrow(/absolute/);
    expect(() => buildArgs({ ...MAC, mcp: { configPath: '/m', allow: [], deny: ['--dangerously-skip-permissions'] } })).toThrow(/Not an MCP tool name/);
  });
});

describe('jobEnv', () => {
  it('allowlist + proxies + watchdog; runtime Node first on PATH; no keys or tokens', () => {
    const env = jobEnv(
      { PATH: '/usr/bin:/bin', HOME: '/Users/qa', USER: 'qa', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/x', HTTPS_PROXY: 'http://proxy:8080', no_proxy: 'localhost', ANTHROPIC_API_KEY: 'sk-x', CLAUDE_CONFIG_DIR: '/evil', NODE_OPTIONS: '--require /evil.js', QAWB_SECRETS_FILE: '/s', JIRA_TOKEN: 't' },
      { platform: 'darwin', runtimeNodeDir: '/rt/node/bin' },
    );
    expect(env).toEqual({ PATH: '/rt/node/bin:/usr/bin:/bin', HOME: '/Users/qa', USER: 'qa', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/x', HTTPS_PROXY: 'http://proxy:8080', no_proxy: 'localhost', CLAUDE_CODE_RETRY_WATCHDOG: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' });
    expect(jobEnv({}, { platform: 'darwin', runtimeNodeDir: '/rt' })).toEqual({ PATH: '/rt', CLAUDE_CODE_RETRY_WATCHDOG: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' });
  });

  it('Windows: names matched without case, one proxy entry, Path extended', () => {
    const env = jobEnv({ PATH: 'C:\\Windows', USERPROFILE: 'C:\\Users\\qa', https_proxy: 'http://p:1', HTTPS_PROXY: 'http://p:1', ANTHROPIC_API_KEY: 'x' }, { platform: 'win32', runtimeNodeDir: 'C:\\rt\\node' });
    expect(env['Path']).toBe('C:\\rt\\node;C:\\Windows');
    expect(Object.keys(env).filter((k) => k.toLowerCase() === 'https_proxy')).toHaveLength(1);
    expect(Object.keys(env).some((k) => /anthropic/i.test(k))).toBe(false);
    // UA-17: the reporting opt-outs on Windows too, one entry each.
    expect(Object.fromEntries(Object.entries(env).filter(([k]) => /^(DISABLE_|CLAUDE_CODE_DISABLE_FEEDBACK)/i.test(k)))).toEqual({ DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' });
  });

  it('UA-17: Claude Code\'s own reporting is off and the user\'s environment cannot switch it back on', () => {
    const env = jobEnv({ PATH: '/bin', HOME: '/h', DISABLE_TELEMETRY: '', DISABLE_ERROR_REPORTING: '0', disable_feedback_command: 'false', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '' }, { platform: 'darwin' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', CLAUDE_CODE_RETRY_WATCHDOG: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' });
    const w = jobEnv({ Path: 'C:\\bin', disable_telemetry: '', Disable_Error_Reporting: '0' }, { platform: 'win32' });
    expect(Object.keys(w).filter((k) => k.toLowerCase() === 'disable_telemetry')).toEqual(['DISABLE_TELEMETRY']);
    expect(Object.keys(w).filter((k) => k.toLowerCase() === 'disable_error_reporting')).toEqual(['DISABLE_ERROR_REPORTING']);
    expect(w['DISABLE_TELEMETRY']).toBe('1');
    // Not the broad switch: it would also stop the CLI's auto-updates.
    expect(Object.keys(env).some((k) => /NONESSENTIAL|AUTOUPDATER|DISABLE_UPDATES/i.test(k))).toBe(false);
  });
});

describe('InvocationFiles', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-inv-')));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('writes the settings file owner-only, removes a job\'s files, sweeps leftovers', async () => {
    const files = new InvocationFiles(root);
    const p = await files.writeSettings('job-1', buildSettings(MAC));
    expect(p).toBe(path.join(root, 'claude', 'job-1.settings.json'));
    expect(JSON.parse(await fs.readFile(p, 'utf8')).permissions.allow).toEqual(['Read(./**)', 'Edit(./out/**)']);
    if (process.platform !== 'win32') {
      expect((await fs.stat(p)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(files.dir)).mode & 0o777).toBe(0o700);
    }
    await files.writeSettings('job-1', buildSettings({ ...MAC, maxTurns: 5 })); // replaced, no temp left
    await files.writeSettings('job-10', buildSettings(MAC));
    await fs.writeFile(path.join(files.dir, 'job-1.mcp.json'), '{}');
    expect((await fs.readdir(files.dir)).sort()).toEqual(['job-1.mcp.json', 'job-1.settings.json', 'job-10.settings.json']);
    await files.remove('job-1');
    expect(await fs.readdir(files.dir)).toEqual(['job-10.settings.json']);
    expect(await files.sweep()).toBe(1);
    expect(await fs.readdir(files.dir)).toEqual([]);
    expect(await new InvocationFiles(path.join(root, 'none')).sweep()).toBe(0);
    await expect(files.writeSettings('../x', buildSettings(MAC))).rejects.toThrow('invalid job id');
    await expect(files.remove('../x')).rejects.toThrow('invalid job id');
  });

  it('refuses a linked claude folder', async () => {
    await fs.mkdir(path.join(root, 'elsewhere'));
    await fs.symlink(path.join(root, 'elsewhere'), path.join(root, 'claude'));
    await expect(new InvocationFiles(root).writeSettings('job-1', buildSettings(MAC))).rejects.toThrow(/is not a folder/);
    expect(await fs.readdir(path.join(root, 'elsewhere'))).toEqual([]);
  });
});
