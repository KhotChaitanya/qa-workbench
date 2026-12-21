import http from 'node:http';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GuardCore, type Decision, type StartResult } from './guardCore';
import { checkUpstream } from './guardRules';

let staging: http.Server;
let stagingPort = 0;
let prodHits = 0;
const sockets = new Set<net.Socket>();

beforeAll(async () => {
  staging = http.createServer((req, res) => {
    if (req.url?.startsWith('/prod')) prodHits++;
    const delay = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('delay') ?? 0);
    setTimeout(() => res.end('ok'), delay);
  });
  staging.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => staging.listen(0, '127.0.0.1', () => r()));
  stagingPort = (staging.address() as net.AddressInfo).port;
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((r) => staging.close(r));
});

// staging.qa.test and prod.qa.test both point at the loopback test server, seen as a public address.
const resolve = async (h: string) => (net.isIP(h) ? h : '127.0.0.1');
const asPublic = (a: string, h: string, r: { allow: string[]; deny: string[] }) => checkUpstream(a === '127.0.0.1' ? '203.0.113.10' : a, h, r);

let g: GuardCore;
let log: Decision[];
async function begin(listeners = 2, allow = ['staging.qa.test'], checkAddress: typeof asPublic | undefined = asPublic): Promise<StartResult> {
  log = [];
  g = new GuardCore({ resolve, checkAddress, onDecision: (d) => log.push(d) });
  return g.start({ scope: 'run-7', allow, deny: [], listeners });
}
afterEach(async () => {
  for (const s of g?.scopeNames() ?? []) await g.stop(s);
});

function first<T>(a: T[]): T {
  if (a.length === 0) throw new Error('empty');
  return a[0] as T;
}
function second<T>(a: T[]): T {
  if (a.length < 2) throw new Error('too short');
  return a[1] as T;
}

function ctl(
  c: StartResult['control'],
  path: string,
  body: unknown,
  o: { token?: string; method?: string; headers?: Record<string, string>; raw?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((res, rej) => {
    const data = o.raw ?? JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1', port: c.port, path, method: o.method ?? 'POST', agent: false,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${o.token ?? c.token}`, ...o.headers },
      },
      (r) => {
        let b = '';
        r.on('data', (d) => (b += d));
        r.on('end', () => res({ status: r.statusCode ?? 0, json: b ? (JSON.parse(b) as Record<string, unknown>) : {} }));
      },
    );
    req.on('error', rej);
    req.end(o.method === 'GET' ? undefined : data);
  });
}

function viaProxy(port: number, url: string): Promise<number> {
  return new Promise((res) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, agent: false }, (r) => {
      r.resume();
      r.on('end', () => res(r.statusCode ?? 0));
    });
    req.on('error', () => res(-1));
    req.end();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('control channel: access', () => {
  it('listens on 127.0.0.1 with a fresh 256-bit token per scope', async () => {
    const a = await begin();
    const b = await g.start({ scope: 'run-8', allow: [], deny: [], listeners: 1 });
    expect(a.control.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.control.token).not.toBe(b.control.token);
    const addr = await new Promise<string>((r) => {
      const s = net.connect(a.control.port, '127.0.0.1', () => (r(s.remoteAddress ?? ''), s.destroy()));
    });
    expect(addr).toBe('127.0.0.1');
    // Another scope's token does not open this scope.
    expect((await ctl(a.control, '/blocks', { testId: 't' }, { token: b.control.token })).status).toBe(401);
  });

  it('refuses missing or wrong tokens, browsers, other methods and content types', async () => {
    const { control, ports } = await begin();
    const port = first(ports);
    expect((await ctl(control, '/blocks', { testId: 't' }, { token: '' })).status).toBe(401);
    expect((await ctl(control, '/blocks', { testId: 't' }, { token: `${control.token}x` })).status).toBe(401);
    expect((await ctl(control, '/blocks', { testId: 't' }, { headers: { authorization: control.token } })).status).toBe(401);
    expect((await ctl(control, '/blocks', { testId: 't' }, { headers: { origin: 'https://staging.qa.test' } })).status).toBe(403);
    expect((await ctl(control, '/blocks', { testId: 't' }, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await ctl(control, '/blocks', null, { method: 'GET' })).status).toBe(405);
    expect((await ctl(control, '/blocks', { testId: 't' }, { headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await ctl(control, '/nope', {})).status).toBe(404);
    expect((await ctl(control, '/blocks', null, { raw: '[1]' })).status).toBe(400);
    expect((await ctl(control, '/blocks', null, { raw: 'x'.repeat(5000) })).status).toBe(413);
    expect((await ctl(control, '/current-test', { port: 1, testId: 't' })).status).toBe(400); // not this scope's port
    expect((await ctl(control, '/current-test', { port, testId: '' })).status).toBe(400);
    expect((await ctl(control, '/current-test', { port, testId: 'a\nb' })).status).toBe(400);
    expect((await ctl(control, '/current-test', { port: String(port), testId: 't' })).status).toBe(400);
    expect((await ctl(control, '/current-test', { port, testId: 't' })).status).toBe(200);
  });

  it('the control channel closes with its scope', async () => {
    const { control } = await begin();
    await g.stop('run-7');
    const err = await new Promise<string>((r) => net.connect(control.port, '127.0.0.1').on('error', (e: NodeJS.ErrnoException) => r(e.code ?? '')).on('connect', () => r('connected')));
    expect(err).toBe('ECONNREFUSED');
  });

  it('the proxy never connects into the guard itself, even with loopback listed', async () => {
    const { control, ports } = await begin(1, ['127.0.0.1'], undefined);
    const port = first(ports);
    expect(await viaProxy(port, `http://127.0.0.1:${stagingPort}/`)).toBe(200); // listed loopback works
    expect(await viaProxy(port, `http://127.0.0.1:${control.port}/blocks`)).toBe(403);
    expect(await viaProxy(port, `http://127.0.0.1:${port}/`)).toBe(403);
    expect(log.slice(-2).map((d) => d.reason)).toEqual(["the guard's own port", "the guard's own port"]);
  });
});

describe('control channel: attribution and flush', () => {
  it('blocks are attributed to the test current on that worker port', async () => {
    const { control, ports } = await begin(2);
    const [p1, p2] = [first(ports), second(ports)];
    await ctl(control, '/current-test', { port: p1, testId: 'login.spec.ts:3 logs in' });
    await ctl(control, '/current-test', { port: p2, testId: 'cart.spec.ts:9 adds item' });
    const before = prodHits;
    expect(await viaProxy(p1, `http://prod.qa.test:${stagingPort}/prod/beacon`)).toBe(403);
    expect(await viaProxy(p2, `http://staging.qa.test:${stagingPort}/`)).toBe(200);
    expect(prodHits).toBe(before);
    expect((await ctl(control, '/blocks', { testId: 'login.spec.ts:3 logs in' })).json).toEqual({ hosts: ['prod.qa.test'] });
    expect((await ctl(control, '/blocks', { testId: 'cart.spec.ts:9 adds item' })).json).toEqual({ hosts: [] });
    expect(log.map((d) => [d.port, d.testId, d.decision])).toEqual([
      [p1, 'login.spec.ts:3 logs in', 'deny'],
      [p2, 'cart.spec.ts:9 adds item', 'allow'],
    ]);
    // Between tests nothing is attributed.
    await ctl(control, '/current-test', { port: p1, testId: null });
    await viaProxy(p1, `http://other-prod.qa.test:${stagingPort}/`);
    expect(log.at(-1)?.testId).toBeUndefined();
    expect((await ctl(control, '/blocks', { testId: 'login.spec.ts:3 logs in' })).json).toEqual({ hosts: ['prod.qa.test'] });
  });

  it('flush waits at least the quiet time, then returns settled', async () => {
    const { control, ports } = await begin(1);
    const t0 = Date.now();
    expect((await ctl(control, '/flush', { port: first(ports) })).json).toEqual({ settled: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('flush waits for an in-flight request and for a beacon that arrives after the call', async () => {
    const { control, ports } = await begin(1);
    const port = first(ports);
    await ctl(control, '/current-test', { port, testId: 't1' });
    const slow = viaProxy(port, `http://staging.qa.test:${stagingPort}/?delay=700`);
    await sleep(50);
    const t0 = Date.now();
    const flushing = ctl(control, '/flush', { port });
    await sleep(150);
    const beacon = viaProxy(port, `http://prod.qa.test:${stagingPort}/prod/late-beacon`); // late, still test t1
    expect((await flushing).json).toEqual({ settled: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900); // ~650 ms in flight + 300 ms quiet
    expect(await slow).toBe(200);
    expect(await beacon).toBe(403);
    expect((await ctl(control, '/blocks', { testId: 't1' })).json).toEqual({ hosts: ['prod.qa.test'] });
  });

  it('flush gives up at the cap and says so', async () => {
    const { ports } = await begin(1);
    const port = first(ports);
    const hanging = viaProxy(port, `http://staging.qa.test:${stagingPort}/?delay=2000`);
    await sleep(50);
    const t0 = Date.now();
    expect(await g.flush('run-7', port, { capMs: 400 })).toEqual({ settled: false });
    expect(Date.now() - t0).toBeLessThan(1000);
    await g.stop('run-7');
    await hanging;
  });

  it('a blocked CONNECT and a refused tunnel do not stay in flight', async () => {
    const { ports } = await begin(1);
    const port = first(ports);
    await new Promise<void>((r) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: 'prod.qa.test:443', agent: false });
      req.on('connect', (_res, sock) => (sock.destroy(), r()));
      req.end();
    });
    expect(await g.flush('run-7', port, { quietMs: 100, capMs: 1000 })).toEqual({ settled: true });
  });
});
