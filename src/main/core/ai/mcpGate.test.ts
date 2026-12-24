import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const GATE = path.resolve(__dirname, '../../../../runtime/mcp-gate.cjs');

interface Gate {
  fromClient(line: string): { forward?: string; reply?: { id: unknown; result: { isError: boolean; content: { text: string }[] } } };
  fromServer(line: string): string;
}
const gateModule = createRequire(__filename)(GATE) as {
  parseArgs(argv: string[]): { allow: Set<string>; server: string[] };
  navigateProblem(url: unknown): string | null;
  createGate(allow: Set<string>): Gate;
};
const { parseArgs, navigateProblem, createGate } = gateModule;

const call = (id: unknown, name: unknown, args: object = {}) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

describe('mcp-gate parseArgs', () => {
  it('reads the allowlist and the server command', () => {
    const o = parseArgs(['--allow', 'browser_navigate,browser_click', '--', '/rt/cli.js', '--headless']);
    expect([...o.allow]).toEqual(['browser_navigate', 'browser_click']);
    expect(o.server).toEqual(['/rt/cli.js', '--headless']);
  });

  it.each([
    [['/rt/cli.js']],
    [['--allow', 'browser_click', '/rt/cli.js']],
    [['--allow', 'browser_click', '--']],
    [['--allow', '', '--', '/rt/cli.js']],
    [['--allow', 'browser_click', 'x', '--', '/rt/cli.js']],
    [['--allow', 'Browser-Click', '--', '/rt/cli.js']],
    [['--deny', 'browser_click', '--', '/rt/cli.js']],
  ])('refuses %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });
});

describe('mcp-gate navigateProblem (scheme block)', () => {
  it.each(['https://staging.example.com/login', 'http://127.0.0.1:5173/', 'HTTPS://Staging.Example.com'])('lets %s through', (url) => {
    expect(navigateProblem(url)).toBeNull();
  });

  it.each([
    'file:///etc/passwd',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://staging.example.com',
    'data:text/html,<h1>x</h1>',
    'javascript:alert(1)',
    'about:blank',
    'chrome-extension://abc/x.html',
    'staging.example.com',
    '/relative',
    '',
  ])('blocks %s', (url) => {
    expect(navigateProblem(url)).toMatch(/blocked|full http/);
  });

  it('blocks a missing or non-string URL', () => {
    expect(navigateProblem(undefined)).not.toBeNull();
    expect(navigateProblem(42)).not.toBeNull();
  });
});

describe('mcp-gate createGate', () => {
  const allow = new Set(['browser_navigate', 'browser_click']);

  it('forwards an allowed tool call unchanged', () => {
    const g = createGate(allow);
    const line = call(1, 'browser_click', { target: 'e1' });
    expect(g.fromClient(line)).toEqual({ forward: line });
  });

  it('answers a call to any other tool itself, with the same id, and forwards nothing', () => {
    const g = createGate(allow);
    for (const [id, name] of [
      [2, 'browser_run_code_unsafe'],
      ['abc', 'browser_evaluate'],
      [3, 'browser_tabs'],
      [4, undefined],
      [5, 7],
    ] as const) {
      const out = g.fromClient(call(id, name));
      expect(out.forward).toBeUndefined();
      expect(out.reply?.id).toBe(id);
      expect(out.reply?.result.isError).toBe(true);
      expect(out.reply?.result.content[0]?.text).toMatch(/^Blocked by QA Workbench: the tool .* is not allowed/);
    }
  });

  it('answers browser_navigate to a blocked scheme itself and forwards an http(s) one', () => {
    const g = createGate(allow);
    const bad = g.fromClient(call(9, 'browser_navigate', { url: 'chrome://settings' }));
    expect(bad.forward).toBeUndefined();
    expect(bad.reply?.result.content[0]?.text).toContain('chrome: scheme is blocked');
    const missing = g.fromClient(call(10, 'browser_navigate'));
    expect(missing.reply?.result.isError).toBe(true);
    const good = call(11, 'browser_navigate', { url: 'https://staging.example.com' });
    expect(g.fromClient(good)).toEqual({ forward: good });
  });

  it('checks the URL only for browser_navigate', () => {
    const g = createGate(new Set(['browser_click']));
    const line = call(1, 'browser_click', { url: 'chrome://settings' });
    expect(g.fromClient(line)).toEqual({ forward: line });
  });

  it('drops lines that are not a JSON-RPC object (including batches)', () => {
    const g = createGate(allow);
    expect(g.fromClient('not json')).toEqual({});
    expect(g.fromClient('null')).toEqual({});
    expect(g.fromClient('7')).toEqual({});
    expect(g.fromClient(`[${call(1, 'browser_run_code_unsafe')}]`)).toEqual({});
  });

  it('forwards notifications and other requests', () => {
    const g = createGate(allow);
    const n = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(g.fromClient(n)).toEqual({ forward: n });
    const init = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
    expect(g.fromClient(init)).toEqual({ forward: init });
  });

  it('drops a tools/call without an id (not MCP), whatever the tool', () => {
    const g = createGate(allow);
    for (const name of ['browser_evaluate', 'browser_click']) {
      expect(g.fromClient(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name } }))).toEqual({});
    }
  });

  const tools = [{ name: 'browser_navigate' }, { name: 'browser_evaluate' }, { name: 'browser_click' }, { name: 'browser_tabs' }, {}, null];

  it('filters the answer to a tools/list request to the allowlist', () => {
    const g = createGate(allow);
    g.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 'L1', method: 'tools/list' }));
    const out = JSON.parse(g.fromServer(JSON.stringify({ jsonrpc: '2.0', id: 'L1', result: { tools, nextCursor: 'x' } })));
    expect(out.result.tools.map((t: { name: string }) => t.name)).toEqual(['browser_navigate', 'browser_click']);
    expect(out.result.nextCursor).toBe('x');
  });

  it('filters only the answers to tools/list requests, once each', () => {
    const g = createGate(allow);
    g.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    const other = JSON.stringify({ jsonrpc: '2.0', id: '1', result: { tools } }); // string "1" is another id
    expect(g.fromServer(other)).toBe(other);
    const serverRequest = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'roots/list' });
    expect(g.fromServer(serverRequest)).toBe(serverRequest);
    const answer = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } });
    expect(JSON.parse(g.fromServer(answer)).result.tools).toHaveLength(2);
    expect(g.fromServer(answer)).toBe(answer); // already answered
  });

  it('passes server lines through untouched when no tools/list is pending', () => {
    const g = createGate(allow);
    const big = JSON.stringify({ jsonrpc: '2.0', id: 3, result: { tools } });
    expect(g.fromServer(big)).toBe(big);
    g.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }));
    expect(g.fromServer('garbage')).toBe('garbage');
    const err = JSON.stringify({ jsonrpc: '2.0', id: 4, error: { code: -1, message: 'x' } });
    expect(g.fromServer(err)).toBe(err);
  });
});

describe('mcp-gate process', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-gate-'));
    // A stand-in MCP server: answers tools/list with four tools, echoes tools/call names, exits 7 on stdin end.
    await fs.writeFile(
      path.join(dir, 'server.cjs'),
      `const rl = require('node:readline').createInterface({ input: process.stdin });
       rl.on('line', (l) => { const m = JSON.parse(l);
         if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'browser_navigate' }, { name: 'browser_evaluate' }, { name: 'browser_click' }, { name: 'browser_tabs' }] } }) + '\\n');
         if (m.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ran ' + m.params.name + ' ' + process.argv.slice(2).join(' ') }] } }) + '\\n');
       });
       rl.on('close', () => process.exit(7));`,
    );
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('runs the server, filters both directions and exits with its code', async () => {
    const p = spawn(process.execPath, [GATE, '--allow', 'browser_navigate,browser_click', '--', path.join(dir, 'server.cjs'), '--headless'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    const send = (m: string) => p.stdin.write(`${m}\n`);
    send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    send(call(2, 'browser_evaluate', { function: '() => document.cookie' }));
    send(call(3, 'browser_navigate', { url: 'view-source:https://staging.example.com' }));
    send(call(4, 'browser_click', { target: 'e1' }));
    p.stdin.end();
    const code = await new Promise<number | null>((resolve) => p.on('close', resolve));
    expect(code).toBe(7);
    const msgs = out.trim().split('\n').map((l) => JSON.parse(l) as { id: number; result: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] } });
    const byId = new Map(msgs.map((m) => [m.id, m.result]));
    expect(byId.get(1)?.tools?.map((t) => t.name)).toEqual(['browser_navigate', 'browser_click']);
    expect(byId.get(2)?.isError).toBe(true);
    expect(byId.get(3)?.content?.[0]?.text).toContain('view-source: scheme is blocked');
    expect(byId.get(4)?.content?.[0]?.text).toBe('ran browser_click --headless');
    expect(msgs).toHaveLength(4);
  });

  it('refuses bad arguments with exit code 2 and starts nothing', async () => {
    const p = spawn(process.execPath, [GATE, '--allow', '', '--', path.join(dir, 'server.cjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
    expect(await new Promise((resolve) => p.on('close', resolve))).toBe(2);
    expect(err).toContain('allowlist is empty');
  });
});
