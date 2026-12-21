import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { validateData } from '../schemas';
import { GuardCore, type Decision } from './guardCore';
import { GuardLog } from './guardLog';
import { checkUpstream } from './guardRules';
import { runGuardSection } from './runGuardSection';

let dir: string;
let server: http.Server;
let sport = 0;
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'qawb-guardlog-')));
  server = http.createServer((_q, r) => r.end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  sport = (server.address() as net.AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const lines = (f: string) => readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
const d = (over: Partial<Decision> = {}): Decision => ({ scope: 'run-1', port: 5000, host: 'prod.qa.test', targetPort: 443, kind: 'connect', decision: 'deny', reason: 'not allowed', ts: Date.UTC(2026, 11, 21, 10), ...over });

describe('GuardLog', () => {
  it('writes one JSON line per decision, in order, owner-only', async () => {
    const f = path.join(dir, 'a.log');
    const log = await GuardLog.open(f);
    log.write(d({ testId: 't1' }));
    log.write(d({ host: 'staging.qa.test', decision: 'allow', reason: undefined, kind: 'navigation' }));
    expect(await log.close()).toEqual({ lines: 2, truncated: false });
    expect(lines(f)).toEqual([
      { ts: '2026-12-21T10:00:00.000Z', scope: 'run-1', port: 5000, testId: 't1', host: 'prod.qa.test', targetPort: 443, kind: 'connect', decision: 'deny', reason: 'not allowed' },
      { ts: '2026-12-21T10:00:00.000Z', scope: 'run-1', port: 5000, host: 'staging.qa.test', targetPort: 443, kind: 'navigation', decision: 'allow' },
    ]);
    if (process.platform !== 'win32') expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  it('stops at the size cap with one truncated marker', async () => {
    const f = path.join(dir, 'b.log');
    const log = await GuardLog.open(f, 600);
    for (let i = 0; i < 20; i++) log.write(d({ testId: `t${i}` }));
    const st = await log.close();
    expect(st.truncated).toBe(true);
    const ls = lines(f);
    expect(ls.at(-1)).toMatchObject({ truncated: true });
    expect(ls.filter((l) => l.truncated)).toHaveLength(1);
    expect(ls.length - 1).toBe(st.lines);
    expect(statSync(f).size).toBeLessThan(600 + 200);
  });

  it('needs an absolute path in an existing folder', async () => {
    await expect(GuardLog.open('relative.log')).rejects.toThrow(/absolute/);
    await expect(GuardLog.open(path.join(dir, 'missing', 'x.log'))).rejects.toThrow(/ENOENT/);
  });
});

describe('guard.log from the proxy (C-09b)', () => {
  let g: GuardCore;
  afterEach(async () => {
    for (const s of g?.scopeNames() ?? []) await g.stop(s);
  });
  const asPublic = (a: string, h: string, r: { allow: string[]; deny: string[] }) => checkUpstream(a === '127.0.0.1' ? '203.0.113.10' : a, h, r);
  const get = (port: number, url: string, headers: Record<string, string> = {}) =>
    new Promise<number>((res) => {
      const q = http.request({ host: '127.0.0.1', port, path: url, headers, agent: false }, (r) => (r.resume(), r.on('end', () => res(r.statusCode ?? 0))));
      q.on('error', () => res(-1));
      q.end();
    });

  it('logs every decision with port, test and kind, never the path or query; stop() returns after the log is on disk', async () => {
    const f = path.join(dir, 'run.log');
    g = new GuardCore({ resolve: async () => '127.0.0.1', checkAddress: asPublic });
    const { ports } = await g.start({ scope: 'run-9', allow: ['staging.qa.test'], deny: [], listeners: 1, logPath: f });
    const port = ports[0] as number;
    g.setCurrentTest('run-9', port, 'login.spec.ts:3');
    await get(port, `http://staging.qa.test:${sport}/login?token=SECRET123`, { 'upgrade-insecure-requests': '1' });
    await get(port, `http://prod.qa.test:${sport}/track?user=asha`, {});
    await get(port, `http://prod.qa.test:${sport}/`, { 'sec-fetch-mode': 'navigate' });
    g.setCurrentTest('run-9', port, null);
    await get(port, `http://cdn.other.test:${sport}/x.js`);
    const summary = await g.stop('run-9');
    const raw = readFileSync(f, 'utf8');
    expect(raw).not.toMatch(/SECRET123|token|asha|track|login\?/);
    expect(lines(f).map((l) => [l.testId ?? null, l.host, l.kind, l.decision])).toEqual([
      ['login.spec.ts:3', 'staging.qa.test', 'navigation', 'allow'],
      ['login.spec.ts:3', 'prod.qa.test', 'subresource', 'deny'],
      ['login.spec.ts:3', 'prod.qa.test', 'navigation', 'deny'],
      [null, 'cdn.other.test', 'subresource', 'deny'],
    ]);
    expect(summary.log).toEqual({ lines: 4, truncated: false });
    expect(summary.blocked).toEqual([
      { host: 'prod.qa.test', kind: 'subresource', testId: 'login.spec.ts:3', count: 1 },
      { host: 'prod.qa.test', kind: 'navigation', testId: 'login.spec.ts:3', count: 1 },
      { host: 'cdn.other.test', kind: 'subresource', count: 1 },
    ]);
  });

  it('a scope whose log cannot be opened never starts listening', async () => {
    g = new GuardCore();
    await expect(g.start({ scope: 'run-x', allow: [], deny: [], listeners: 1, logPath: path.join(dir, 'nope', 'guard.log') })).rejects.toThrow(/ENOENT/);
    expect(g.scopeNames()).toEqual([]);
  });
});

describe('runGuardSection', () => {
  it('maps tests to test cases, merges counts, and gives a valid run record', () => {
    const section = runGuardSection(
      {
        hostsContacted: ['staging.qa.test', 'cdn.qa.test', 'staging.qa.test'],
        blocked: [
          { host: 'prod.qa.test', kind: 'navigation', testId: 'pw-1', count: 1 },
          { host: 'prod.qa.test', kind: 'navigation', testId: 'pw-1-retry1', count: 2 },
          { host: 'ads.qa.test', kind: 'connect', testId: 'pw-2', count: 1 },
          { host: '::1', kind: 'subresource', count: 1 },
          { host: 'bad?host', kind: 'connect', testId: 'unknown', count: 1 },
        ],
      },
      (t) => ({ 'pw-1': 'TC-DEMO-LOGIN-001', 'pw-1-retry1': 'TC-DEMO-LOGIN-001', 'pw-2': 'TC-DEMO-CART-002' })[t],
    );
    expect(section).toEqual({
      hostsContacted: ['cdn.qa.test', 'staging.qa.test'],
      blocked: [
        { host: '::1', kind: 'subresource', count: 1 },
        { host: 'ads.qa.test', kind: 'connect', testCaseId: 'TC-DEMO-CART-002', count: 1 },
        { host: 'bad?host', kind: 'connect', count: 1 },
        { host: 'prod.qa.test', kind: 'navigation', testCaseId: 'TC-DEMO-LOGIN-001', count: 3 },
      ],
    });
    const record = {
      schemaVersion: 1, runId: 'run-20261221-1', project: 'demo', selection: { testCaseIds: ['TC-DEMO-LOGIN-001'] }, mode: 'fast',
      startedAt: '2026-12-21T10:00:00Z', guard: section, results: [],
    };
    const v = validateData('run', record);
    expect(v.ok ? 'valid' : JSON.stringify(v.errors)).toBe('valid');
  });
});
