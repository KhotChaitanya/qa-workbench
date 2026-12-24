import { describe, expect, it } from 'vitest';
import { initEvent } from './__fixtures__/claudeInit';
import { BROWSER_TOOL_ALLOW, claudeToolName } from './playwrightMcp';
import { checkInit, type GateExpectation } from './startGate';

const WS = '/Users/qa/QA-Workbench/.jobs/job1';
const SRC = '/Users/qa/QA-Workbench/apps/demo/source';
const ALLOW = BROWSER_TOOL_ALLOW.map(claudeToolName);
const plain: GateExpectation = { platform: 'darwin', workspace: [WS], sourceDir: null, mcp: null };
const browser: GateExpectation = { ...plain, mcp: { server: 'playwright', allow: ALLOW } };
const browserInit = (over: Record<string, unknown> = {}) =>
  initEvent(WS, { tools: ['Edit', 'Glob', 'Grep', 'Read', 'Write', ...ALLOW], mcp_servers: [{ name: 'playwright', status: 'connected', source: 'dynamic' }], ...over });

describe('checkInit: what S-01 recorded passes', () => {
  it('restricted, no MCP', () => {
    expect(checkInit(initEvent(WS), plain)).toEqual([]);
  });

  it('browser job with exactly the allowlist, server connected', () => {
    expect(checkInit(browserInit(), browser)).toEqual([]);
  });

  it('a subset of the tools is fine', () => {
    expect(checkInit(initEvent(WS, { tools: ['Read'] }), plain)).toEqual([]);
    expect(checkInit(browserInit({ tools: ['Read', ALLOW[0]] }), browser)).toEqual([]);
  });

  it('Knowledge job: the source folder as the one extra folder, either spelling', () => {
    const e = { ...plain, sourceDir: [SRC, '/private/x/source'] };
    expect(checkInit(initEvent(WS, { additional_directories: [SRC] }), e)).toEqual([]);
    expect(checkInit(initEvent(WS, { additional_directories: ['/private/x/source/'] }), e)).toEqual([]);
  });

  it('the workspace by its real path, with a trailing slash, or in another case on macOS', () => {
    const e = { ...plain, workspace: [WS, '/private/var/ws'] };
    expect(checkInit(initEvent('/private/var/ws/'), e)).toEqual([]);
    expect(checkInit(initEvent(WS.toUpperCase()), e)).toEqual([]);
  });

  it('a newer Claude Code and an empty memory entry are fine', () => {
    expect(checkInit(initEvent(WS, { claude_code_version: '2.2.0', memory_paths: {} }), plain)).toEqual([]);
  });
});

describe('checkInit: drift is reported', () => {
  const one = (init: Record<string, unknown>, e: GateExpectation = plain) => {
    const p = checkInit(init, e);
    expect(p).toHaveLength(1);
    return p[0];
  };

  it.each(['Bash', 'WebFetch', 'Agent', 'NotebookEdit', 'read'])('built-in tool %s', (t) => {
    expect(one(initEvent(WS, { tools: ['Read', t] }))).toBe(`unexpected tool ${t}`);
  });

  it('an MCP tool outside the allowlist, or any MCP tool in a job without MCP', () => {
    expect(one(browserInit({ tools: ['Read', ...ALLOW, 'mcp__playwright__browser_evaluate'] }), browser)).toBe('unexpected tool mcp__playwright__browser_evaluate');
    expect(one(initEvent(WS, { tools: ['Read', ALLOW[0]] }))).toBe(`unexpected tool ${ALLOW[0]}`);
  });

  it('MCP servers not exactly as expected', () => {
    expect(one(initEvent(WS, { mcp_servers: [{ name: 'playwright', status: 'connected' }] }))).toMatch(/^MCP servers are \[playwright\], expected \[\]/);
    expect(one(browserInit({ mcp_servers: [] }), browser)).toMatch(/expected \[playwright\]/);
    expect(one(browserInit({ mcp_servers: [{ name: 'playwright', status: 'connected' }, { name: 'github', status: 'connected' }] }), browser)).toMatch(/\[playwright, github\]/);
    expect(one(browserInit({ mcp_servers: [{ name: 'other', status: 'connected' }] }), browser)).toMatch(/\[other\]/);
  });

  it('the MCP server did not connect', () => {
    expect(one(browserInit({ mcp_servers: [{ name: 'playwright', status: 'failed' }] }), browser)).toBe('MCP server playwright is failed');
    expect(one(browserInit({ mcp_servers: [{ name: 'playwright' }] }), browser)).toBe('MCP server playwright is not connected');
  });

  it('a plugin that is not built in', () => {
    expect(one(initEvent(WS, { plugins: [{ name: 'x', source: 'x@some-marketplace' }] }))).toBe('plugin x@some-marketplace is loaded');
    expect(one(initEvent(WS, { plugins: [{ name: 'x', source: 'builtin@evil' }] }))).toBe('plugin builtin@evil is loaded');
  });

  it.each(['default', 'acceptEdits', 'bypassPermissions', undefined])('permission mode %s', (m) => {
    expect(one(initEvent(WS, { permissionMode: m }))).toMatch(/^permission mode is .*, expected dontAsk$/);
  });

  it('another working folder, including a parent or a sibling with the same prefix', () => {
    for (const cwd of ['/Users/qa/QA-Workbench', '/Users/qa/QA-Workbench/.jobs/job10', '/Users/qa']) {
      expect(one(initEvent(WS, { cwd }))).toBe('the working folder is not the job workspace');
    }
  });

  it('case differences count on Linux', () => {
    expect(one(initEvent(WS.toUpperCase()), { ...plain, platform: 'linux' })).toBe('the working folder is not the job workspace');
  });

  it('extra folders not as expected', () => {
    expect(one(initEvent(WS, { additional_directories: ['/Users/qa'] }))).toMatch(/^extra folders/);
    const e = { ...plain, sourceDir: [SRC] };
    expect(one(initEvent(WS, { additional_directories: [] }), e)).toMatch(/^extra folders/);
    expect(one(initEvent(WS, { additional_directories: [SRC, '/Users/qa'] }), e)).toMatch(/^extra folders/);
    expect(one(initEvent(WS, { additional_directories: ['/Users/qa/QA-Workbench/apps/demo'] }), e)).toMatch(/^extra folders/);
  });

  it('skills, slash commands, memory folders', () => {
    expect(one(initEvent(WS, { skills: ['grill-me'] }))).toBe('skills are loaded: grill-me');
    expect(one(initEvent(WS, { slash_commands: ['review'] }))).toBe('slash commands are loaded: review');
    expect(one(initEvent(WS, { memory_paths: { auto: '/Users/qa/.claude/projects/x/memory/' } }))).toBe('memory folders are active (auto)');
  });

  it('an older Claude Code', () => {
    expect(one(initEvent(WS, { claude_code_version: '2.1.347' }))).toBe('Claude Code 2.1.347 is older than 2.1.348');
  });

  it.each([
    ['tools', 'Read'],
    ['tools', [1]],
    ['mcp_servers', undefined],
    ['mcp_servers', [{ status: 'connected' }]],
    ['plugins', undefined],
    ['plugins', [{ name: 'x' }]],
    ['cwd', undefined],
    ['additional_directories', undefined],
    ['skills', undefined],
    ['slash_commands', undefined],
    ['memory_paths', 'x'],
    ['claude_code_version', 'next'],
    ['claude_code_version', undefined],
  ])('a changed shape fails closed: %s = %j', (field, value) => {
    expect(checkInit(initEvent(WS, { [field]: value }), plain)).toContain(`init.${field} is missing or has an unknown shape`);
  });

  it('not an init event at all', () => {
    expect(checkInit(initEvent(WS, { subtype: 'other' }), plain)).toContain('not a system/init event');
    expect(checkInit(initEvent(WS, { type: 'assistant' }), plain)).toContain('not a system/init event');
  });

  it('reports every problem, not just the first', () => {
    expect(checkInit(initEvent(WS, { tools: ['Bash'], permissionMode: 'default', skills: ['x'] }), plain)).toHaveLength(3);
  });
});
