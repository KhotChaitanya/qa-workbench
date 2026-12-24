import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildArgs, buildSettings, InvocationFiles, type InvocationInput } from './claudeInvocation';
import { BROWSER_TOOL_ALLOW, BROWSER_TOOL_DENY, buildBrowserMcp, claudeToolName, PLAYWRIGHT_MCP_TOOLS, PLAYWRIGHT_MCP_VERSION, type McpConfigInput } from './playwrightMcp';

const ROOT = path.resolve(__dirname, '../../../..');

const input = (o: Partial<McpConfigInput> = {}): McpConfigInput => ({
  platform: 'darwin',
  node: '/App/resources/node/bin/node',
  gateScript: '/App/resources/runtime/mcp-gate.cjs',
  pwDir: '/Users/qa/Library/Application Support/QA Workbench/runtime/1.0.0/pw',
  workspace: '/Users/qa/QA-Workbench/.jobs/job1',
  proxyPort: 41234,
  storageState: '/Users/qa/Library/Application Support/QA Workbench/auth/consumers/job1.json',
  env: { PATH: '/App/resources/node/bin:/usr/bin', PLAYWRIGHT_BROWSERS_PATH: '/x/ms-playwright' },
  ...o,
});

describe('pinned Playwright MCP', () => {
  it('the runtime template pins the version this tool list was read from', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'runtime/pw/package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies['@playwright/mcp']).toBe(PLAYWRIGHT_MCP_VERSION);
    const lock = JSON.parse(await fs.readFile(path.join(ROOT, 'runtime/pw/package-lock.json'), 'utf8')) as { packages: Record<string, { version: string }> };
    expect(lock.packages['node_modules/@playwright/mcp']?.version).toBe(PLAYWRIGHT_MCP_VERSION);
  });

  it('allow and deny split the exposed tools exactly, and the risky ones are denied', () => {
    expect(new Set(PLAYWRIGHT_MCP_TOOLS).size).toBe(PLAYWRIGHT_MCP_TOOLS.length);
    expect(BROWSER_TOOL_ALLOW).toHaveLength(12);
    for (const t of BROWSER_TOOL_ALLOW) expect(PLAYWRIGHT_MCP_TOOLS).toContain(t);
    expect([...BROWSER_TOOL_ALLOW, ...BROWSER_TOOL_DENY].sort()).toEqual([...PLAYWRIGHT_MCP_TOOLS].sort());
    for (const t of ['browser_run_code_unsafe', 'browser_evaluate', 'browser_tabs', 'browser_file_upload', 'browser_drop', 'browser_network_request', 'browser_network_requests', 'browser_console_messages'] as const) {
      expect(BROWSER_TOOL_DENY).toContain(t);
    }
  });
});

describe('buildBrowserMcp (design §3.1)', () => {
  it('starts the pinned server through the gate with the exact options', () => {
    const { config, allow, deny } = buildBrowserMcp(input());
    const s = config.mcpServers['playwright'];
    expect(Object.keys(config.mcpServers)).toEqual(['playwright']);
    expect(s?.type).toBe('stdio');
    expect(s?.command).toBe('/App/resources/node/bin/node');
    expect(s?.args).toEqual([
      '/App/resources/runtime/mcp-gate.cjs',
      '--allow',
      BROWSER_TOOL_ALLOW.join(','),
      '--',
      '/Users/qa/Library/Application Support/QA Workbench/runtime/1.0.0/pw/node_modules/@playwright/mcp/cli.js',
      '--headless',
      '--isolated',
      '--storage-state',
      '/Users/qa/Library/Application Support/QA Workbench/auth/consumers/job1.json',
      '--proxy-server',
      'http://127.0.0.1:41234',
      '--proxy-bypass',
      '<-loopback>',
      '--block-service-workers',
      '--no-webmcp',
      '--output-dir',
      '/Users/qa/QA-Workbench/.jobs/job1/mcp-artifacts',
    ]);
    expect(s?.args.join(' ')).not.toMatch(/unrestricted|--caps|--extension|--cdp|--port|--host|--secrets|--save-session|--shared-browser-context|--no-sandbox/);
    expect(s?.env).toEqual(input().env);
    expect(allow).toEqual(BROWSER_TOOL_ALLOW.map((t) => `mcp__playwright__${t}`));
    expect(deny).toEqual(BROWSER_TOOL_DENY.map(claudeToolName));
    expect(deny).toContain('mcp__playwright__browser_run_code_unsafe');
  });

  it('copies the environment instead of sharing it', () => {
    const i = input();
    const s = buildBrowserMcp(i).config.mcpServers['playwright'];
    expect(s?.env).not.toBe(i.env);
  });

  it('leaves the storage state out for a signed-out browser', () => {
    for (const storageState of [null, undefined]) {
      const args = buildBrowserMcp(input({ storageState })).config.mcpServers['playwright']?.args ?? [];
      expect(args).not.toContain('--storage-state');
      expect(args).toContain('--isolated');
    }
  });

  it('builds Windows paths', () => {
    const s = buildBrowserMcp(
      input({ platform: 'win32', node: 'C:\\App\\resources\\node\\node.exe', gateScript: 'C:\\App\\resources\\runtime\\mcp-gate.cjs', pwDir: 'C:\\Users\\qa\\AppData\\Roaming\\QA Workbench\\runtime\\1.0.0\\pw', workspace: 'D:\\QA-Workbench\\.jobs\\job1', storageState: null }),
    ).config.mcpServers['playwright'];
    expect(s?.args[4]).toBe('C:\\Users\\qa\\AppData\\Roaming\\QA Workbench\\runtime\\1.0.0\\pw\\node_modules\\@playwright\\mcp\\cli.js');
    expect(s?.args.at(-1)).toBe('D:\\QA-Workbench\\.jobs\\job1\\mcp-artifacts');
  });

  it.each([
    [{ node: 'node' }],
    [{ gateScript: 'runtime/mcp-gate.cjs' }],
    [{ pwDir: './pw' }],
    [{ workspace: '.jobs/job1' }],
    [{ storageState: 'auth.json' }],
    [{ platform: 'win32' as const }],
    [{ platform: 'win32' as const, node: 'C:\\n\\node.exe', gateScript: 'C:\\g.cjs', pwDir: 'C:\\pw', workspace: '\\QA-Workbench\\.jobs\\job1', storageState: null }],
    [{ platform: 'win32' as const, node: 'C:\\n\\node.exe', gateScript: 'C:\\g.cjs', pwDir: 'C:pw', workspace: 'C:\\w', storageState: null }],
  ])('refuses a relative path: %j', (o) => {
    expect(() => buildBrowserMcp(input(o))).toThrow(/must be absolute/);
  });

  it.each([0, -1, 65536, 1.5, Number.NaN])('refuses guard port %s', (proxyPort) => {
    expect(() => buildBrowserMcp(input({ proxyPort }))).toThrow(/guard port/);
  });

  it('accepts ports 1 and 65535', () => {
    expect(() => buildBrowserMcp(input({ proxyPort: 1 }))).not.toThrow();
    expect(() => buildBrowserMcp(input({ proxyPort: 65535 }))).not.toThrow();
  });

  it('its tool names fit the job settings and the CLI denylist', () => {
    const mcp = buildBrowserMcp(input());
    const inv: InvocationInput = {
      platform: 'darwin',
      home: '/Users/qa',
      userData: '/Users/qa/Library/Application Support/QA Workbench',
      dataRoot: '/Users/qa/QA-Workbench',
      workspace: '/Users/qa/QA-Workbench/.jobs/job1',
      jobId: 'job1',
      maxTurns: 30,
      mode: 'restricted',
      settingsPath: '/s/job1.settings.json',
      mcp: { configPath: '/s/job1.mcp.json', allow: mcp.allow, deny: mcp.deny },
    };
    expect(buildSettings(inv).permissions.allow).toEqual(['Read(./**)', 'Edit(./out/**)', ...mcp.allow]);
    const args = buildArgs(inv);
    for (const t of mcp.deny) expect(args).toContain(t);
    expect(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2)).toEqual(['--mcp-config', '/s/job1.mcp.json']);
  });
});

describe('InvocationFiles.writeMcpConfig', () => {
  let ud: string;
  beforeEach(async () => {
    ud = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-mcpcfg-'));
  });
  afterEach(async () => {
    await fs.rm(ud, { recursive: true, force: true });
  });

  it('writes <userData>/claude/<jobId>.mcp.json owner-only, and remove() deletes it with the settings', async () => {
    const files = new InvocationFiles(ud);
    const { config } = buildBrowserMcp(input());
    const p = await files.writeMcpConfig('job1', config);
    expect(p).toBe(path.join(ud, 'claude', 'job1.mcp.json'));
    expect(p).toBe(files.mcpConfigPath('job1'));
    expect(JSON.parse(await fs.readFile(p, 'utf8'))).toEqual(config);
    if (process.platform !== 'win32') expect((await fs.stat(p)).mode & 0o777).toBe(0o600);
    await files.writeSettings('job1', { permissions: { allow: [], deny: [], disableBypassPermissionsMode: 'disable', blockWritesOutsideWorkingDirectories: true } });
    await files.writeMcpConfig('job2', config);
    await files.remove('job1');
    expect((await fs.readdir(path.join(ud, 'claude'))).sort()).toEqual(['job2.mcp.json']);
  });

  it('refuses a bad job id', () => {
    const files = new InvocationFiles(ud);
    expect(() => files.mcpConfigPath('../x')).toThrow(/invalid job id/);
  });
});
