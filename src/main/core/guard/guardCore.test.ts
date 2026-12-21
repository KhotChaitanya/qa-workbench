import http from 'node:http';
import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GuardCore, type Decision } from './guardCore';
import { checkUpstream } from './guardRules';

// "staging" serves HTTP, a raw TCP echo (for CONNECT) and a WebSocket-style upgrade echo.
// "prod" counts every connection: any leak through or around the guard shows up as a hit.
let staging: http.Server;
let stagingPort: number;
let echo: net.Server;
let echoPort: number;
let prod: http.Server;
let prodPort: number;
let prodHits = 0;
let stagingHits = 0;
const serverSockets = new Set<net.Socket>();
const lastStagingHeaders: http.IncomingHttpHeaders[] = [];
const resolveMap: Record<string, string> = { 'staging.qa.test': '127.0.0.1', 'prod.qa.test': '127.0.0.1' };
// The test servers listen on loopback but stand in for public hosts: the default address check sees
// them as a public documentation address. The real check on loopback is tested below.
const asPublic = (a: string, h: string, r: { allow: string[]; deny: string[] }) => checkUpstream(a === '127.0.0.1' ? '203.0.113.10' : a, h, r);
const resolve = async (h: string) => {
  if (net.isIP(h)) return h;
  const a = resolveMap[h];
  if (!a) throw new Error('ENOTFOUND');
  return a;
};

beforeAll(async () => {
  staging = http.createServer((req, res) => {
    stagingHits++;
    lastStagingHeaders.push(req.headers);
    res.end(`staging ${req.method} ${req.url}`);
  });
  staging.on('upgrade', (_req, sock: net.Socket) => {
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    sock.on('data', (d) => sock.write(`echo:${d}`));
  });
  echo = net.createServer((s) => s.on('data', (d) => s.write(`tcp-echo:${d}`)));
  prod = http.createServer((_req, res) => res.end('PROD'));
  prod.on('connection', () => prodHits++);
  for (const s of [staging, echo, prod]) s.on('connection', (sock: net.Socket) => { serverSockets.add(sock); sock.once('close', () => serverSockets.delete(sock)); });
  await Promise.all([staging, echo, prod].map((s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))));
  stagingPort = (staging.address() as net.AddressInfo).port;
  echoPort = (echo.address() as net.AddressInfo).port;
  prodPort = (prod.address() as net.AddressInfo).port;
});
afterAll(async () => {
  for (const sock of serverSockets) sock.destroy();
  for (const s of [staging, echo, prod]) await new Promise((r) => s.close(r));
});

let guard: GuardCore;
let decisions: Decision[];
const startGuard = async (listeners = 1, extra: Partial<ConstructorParameters<typeof GuardCore>[0]> = {}) => {
  decisions = [];
  guard = new GuardCore({ resolve, checkAddress: asPublic, onDecision: (d) => decisions.push(d), ...extra });
  return guard.start({ scope: 'run-1', allow: ['staging.qa.test'], deny: [], listeners });
};
afterEach(async () => {
  for (const s of guard?.scopeNames() ?? []) await guard.stop(s);
});

function viaProxy(proxyPort: number, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((res, rej) => {
    const u = new URL(url);
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: url, headers: { host: u.host, ...headers } }, (r) => {
      let body = '';
      r.on('data', (d) => (body += d));
      r.on('end', () => res({ status: r.statusCode ?? 0, body, headers: r.headers }));
    });
    req.on('error', rej);
    req.end();
  });
}
function connect(proxyPort: number, authority: string): Promise<{ status: number; socket: net.Socket; body: string }> {
  return new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: authority });
    // Node reports every reply to CONNECT (also 403/400) through 'connect'; a refusal's body is on the socket.
    req.on('connect', (r, socket, head) => {
      if (r.statusCode === 200) return res({ status: 200, socket, body: '' });
      let body = String(head);
      socket.on('data', (d) => (body += d));
      socket.on('end', () => res({ status: r.statusCode ?? 0, socket, body }));
      socket.on('close', () => res({ status: r.statusCode ?? 0, socket, body }));
    });
    req.on('response', (r) => {
      let body = '';
      r.on('data', (d) => (body += d));
      r.on('end', () => res({ status: r.statusCode ?? 0, socket: r.socket as net.Socket, body }));
    });
    req.on('error', rej);
    req.end();
  });
}
const readOnce = (s: net.Socket) => new Promise<string>((r) => s.once('data', (d) => r(String(d))));

describe('GuardCore listeners', () => {
  it('one scope, one listener per consumer, all on 127.0.0.1', async () => {
    const { ports } = await startGuard(4);
    expect(new Set(ports).size).toBe(4);
    const addrs = await Promise.all(ports.map((p) => new Promise<string>((r) => {
      const s = net.connect(p, '127.0.0.1', () => { r(s.remoteAddress ?? ''); s.destroy(); });
    })));
    expect(addrs.every((a) => a === '127.0.0.1')).toBe(true);
  });

  it('refuses bad scopes, listener counts and duplicate scopes', async () => {
    await startGuard();
    await expect(guard.start({ scope: 'run-1', allow: [], deny: [], listeners: 1 })).rejects.toThrow(/already running/);
    await expect(guard.start({ scope: '../x', allow: [], deny: [], listeners: 1 })).rejects.toThrow(/invalid scope/);
    await expect(guard.start({ scope: 'run-2', allow: [], deny: [], listeners: 0 })).rejects.toThrow(/listener/);
    await expect(guard.start({ scope: 'run-3', allow: [], deny: [], listeners: 33 })).rejects.toThrow(/listener/);
  });
});

describe('HTTP through the guard', () => {
  it('allowed host is proxied; hop-by-hop and proxy credentials are not forwarded', async () => {
    const { ports } = await startGuard();
    const r = await viaProxy(ports[0]!, `http://staging.qa.test:${stagingPort}/hello?x=1`, { 'proxy-authorization': 'Basic c2VjcmV0', 'proxy-connection': 'keep-alive', 'x-keep': 'yes', connection: 'x-drop', 'x-drop': 'gone' });
    expect(r).toMatchObject({ status: 200, body: 'staging GET /hello?x=1' });
    const h = lastStagingHeaders.at(-1)!;
    expect(h['proxy-authorization']).toBeUndefined();
    expect(h['proxy-connection']).toBeUndefined();
    expect(h['x-drop']).toBeUndefined();
    expect(h['x-keep']).toBe('yes');
    expect(h.host).toBe(`staging.qa.test:${stagingPort}`);
  });

  it('blocked host gets 403 with the readable message and never reaches prod', async () => {
    const before = prodHits;
    const { ports } = await startGuard();
    const r = await viaProxy(ports[0]!, `http://prod.qa.test:${prodPort}/beacon`);
    expect(r).toMatchObject({ status: 403, body: 'Blocked by production guard: prod.qa.test' });
    expect(r.headers['x-qawb-guard']).toBe('blocked');
    expect(prodHits).toBe(before);
    expect(decisions.at(-1)).toMatchObject({ scope: 'run-1', host: 'prod.qa.test', kind: 'subresource', decision: 'deny', port: ports[0] });
  });

  it('is not a web server and does not originate TLS; refuses credentials in URLs', async () => {
    const { ports } = await startGuard();
    expect((await viaProxy(ports[0]!, `http://127.0.0.1:${ports[0]}/`).catch(() => ({ status: -1 }))).status).toBe(403); // own port: not on the allow list
    const origin = await new Promise<number>((r) => http.get({ host: '127.0.0.1', port: ports[0], path: '/' }, (res) => { res.resume(); r(res.statusCode ?? 0); }));
    expect(origin).toBe(400);
    expect((await viaProxy(ports[0]!, `https://staging.qa.test:${stagingPort}/`)).status).toBe(400);
    expect((await viaProxy(ports[0]!, `http://user:pw@staging.qa.test:${stagingPort}/`)).status).toBe(400);
  });

  it('an allowed host that does not answer gives 502, not a hang', async () => {
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
    const deadPort = (dead.address() as net.AddressInfo).port;
    await new Promise((r) => dead.close(r));
    const { ports } = await startGuard();
    expect((await viaProxy(ports[0]!, `http://staging.qa.test:${deadPort}/`)).status).toBe(502);
  });

  it('an allowed host that does not resolve is denied', async () => {
    const g = new GuardCore({ resolve, checkAddress: asPublic, onDecision: () => undefined });
    const { ports } = await g.start({ scope: 'run-x', allow: ['nowhere.qa.test'], deny: [], listeners: 1 });
    expect((await viaProxy(ports[0]!, 'http://nowhere.qa.test/')).status).toBe(403);
    await g.stop('run-x');
  });
});

describe('CONNECT and WebSocket', () => {
  it('CONNECT to an allowed host opens a tunnel', async () => {
    const { ports } = await startGuard();
    const c = await connect(ports[0]!, `staging.qa.test:${echoPort}`);
    expect(c.status).toBe(200);
    c.socket.write('ping');
    expect(await readOnce(c.socket)).toBe('tcp-echo:ping');
    c.socket.destroy();
  });

  it('CONNECT to a blocked host gets 403 and never reaches prod', async () => {
    const before = prodHits;
    const { ports } = await startGuard();
    const c = await connect(ports[0]!, `prod.qa.test:${prodPort}`);
    expect(c.status).toBe(403);
    expect(c.body).toBe('Blocked by production guard: prod.qa.test');
    expect(prodHits).toBe(before);
  });

  it('refuses malformed CONNECT targets', async () => {
    const { ports } = await startGuard();
    for (const bad of ['staging.qa.test', 'staging.qa.test:0', 'staging.qa.test:99999', 'a@b:443']) expect((await connect(ports[0]!, bad)).status).toBe(400);
  });

  it('WebSocket upgrade to an allowed host is relayed both ways; to a blocked host refused', async () => {
    const before = prodHits;
    const { ports } = await startGuard();
    const ws = await new Promise<net.Socket>((res, rej) => {
      const req = http.request({ host: '127.0.0.1', port: ports[0], path: `http://staging.qa.test:${stagingPort}/socket`, headers: { host: `staging.qa.test:${stagingPort}`, connection: 'Upgrade', upgrade: 'websocket' } });
      req.on('upgrade', (r, socket) => (r.statusCode === 101 ? res(socket) : rej(new Error(String(r.statusCode)))));
      req.on('error', rej);
      req.end();
    });
    ws.write('hello');
    expect(await readOnce(ws)).toBe('echo:hello');
    ws.destroy();
    const blocked = await new Promise<number>((res) => {
      const req = http.request({ host: '127.0.0.1', port: ports[0], path: `http://prod.qa.test:${prodPort}/socket`, headers: { connection: 'Upgrade', upgrade: 'websocket' } });
      req.on('response', (r) => res(r.statusCode ?? 0));
      req.on('upgrade', () => res(101));
      req.end();
    });
    expect(blocked).toBe(403);
    expect(prodHits).toBe(before);
  });
});

describe('scope lifecycle', () => {
  it('stop() closes the listeners and open tunnels and reports contacted and blocked hosts', async () => {
    const { ports } = await startGuard(2);
    await viaProxy(ports[0]!, `http://staging.qa.test:${stagingPort}/`);
    await viaProxy(ports[1]!, `http://prod.qa.test:${prodPort}/a`);
    await viaProxy(ports[1]!, `http://prod.qa.test:${prodPort}/b`);
    const tunnel = await connect(ports[0]!, `staging.qa.test:${echoPort}`);
    const closed = new Promise((r) => tunnel.socket.once('close', r));
    const summary = await guard.stop('run-1');
    expect(summary).toEqual({ hostsContacted: ['staging.qa.test'], blocked: [{ host: 'prod.qa.test', kind: 'subresource', count: 2 }] });
    await closed; // the open tunnel was cut
    const refused = await new Promise<string>((r) => net.connect(ports[0]!, '127.0.0.1').on('error', (e: NodeJS.ErrnoException) => r(e.code ?? '')).on('connect', () => r('connected')));
    expect(refused).toBe('ECONNREFUSED'); // nothing listens: a browser gets ERR_PROXY_CONNECTION_FAILED, no fallback
  });

  it('scopes are independent', async () => {
    const a = await startGuard();
    const b = await guard.start({ scope: 'job-2', allow: ['prod.qa.test'], deny: [], listeners: 1 });
    expect((await viaProxy(a.ports[0]!, `http://prod.qa.test:${prodPort}/`)).status).toBe(403);
    expect((await viaProxy(b.ports[0]!, `http://prod.qa.test:${prodPort}/`)).status).toBe(200);
    expect((await viaProxy(b.ports[0]!, `http://staging.qa.test:${stagingPort}/`)).status).toBe(403);
  });
});

describe('host rules through the proxy (real defaults, C-09c)', () => {
  let g: GuardCore;
  let log: Decision[];
  const begin = async (allow: string[], deny: string[] = [], resolver: (h: string) => Promise<string | string[]> = resolve) => {
    log = [];
    g = new GuardCore({ resolve: resolver, onDecision: (d) => log.push(d) });
    return (await g.start({ scope: 'rules', allow, deny, listeners: 1 })).ports[0]!;
  };
  afterEach(async () => {
    for (const s of g?.scopeNames() ?? []) await g.stop(s);
  });

  it('an allowed name that resolves to loopback is refused and never reaches the server (rebinding)', async () => {
    const before = stagingHits;
    const port = await begin(['staging.qa.test']);
    const r = await viaProxy(port, `http://staging.qa.test:${stagingPort}/`);
    expect(r.status).toBe(403);
    expect(stagingHits).toBe(before);
    expect(log.at(-1)).toMatchObject({ host: 'staging.qa.test', decision: 'deny', reason: 'loopback address 127.0.0.1 refused' });
    const c = await connect(port, `staging.qa.test:${echoPort}`);
    expect(c.status).toBe(403);
    c.socket.destroy();
  });

  it('IP literals in any spelling are denied unless listed, and logged in canonical form', async () => {
    const port = await begin(['staging.qa.test']);
    for (const h of ['127.0.0.1', '127.1', '2130706433', '0x7f.0.0.1', '[::1]', '[::ffff:127.0.0.1]']) {
      const r = await viaProxy(port, `http://${h}:${stagingPort}/`);
      expect(r.status, h).toBe(403);
    }
    expect(log.map((d) => d.host)).toEqual(['127.0.0.1', '127.0.0.1', '127.0.0.1', '127.0.0.1', '::1', '::ffff:7f00:1']);
    const c = await connect(port, `127.1:${echoPort}`);
    expect(c).toMatchObject({ status: 403, body: 'Blocked by production guard: 127.0.0.1' });
    c.socket.destroy();
  });

  it('an IDNA rule entry matches the punycode host a browser sends', async () => {
    const port = await begin(['Bücher.QA.test', '127.0.0.1'], [], async () => '127.0.0.1');
    expect((await viaProxy(port, `http://xn--bcher-kva.qa.test:${stagingPort}/`)).status).toBe(200);
    expect(log.at(-1)).toMatchObject({ host: 'xn--bcher-kva.qa.test', decision: 'allow' });
  });

  it('with several addresses, the guard connects to the first one that passes the check', async () => {
    const before = stagingHits;
    const port = await begin(['staging.qa.test', '127.0.0.1'], [], async () => ['::1', '127.0.0.1']);
    expect((await viaProxy(port, `http://staging.qa.test:${stagingPort}/`)).status).toBe(200);
    expect(stagingHits).toBe(before + 1);
    const port2 = (await g.start({ scope: 'rules-2', allow: ['staging.qa.test'], deny: [], listeners: 1 })).ports[0]!;
    expect((await viaProxy(port2, `http://staging.qa.test:${stagingPort}/`)).status).toBe(403);
    expect(log.at(-1)).toMatchObject({ scope: 'rules-2', decision: 'deny', reason: 'loopback address ::1 refused' });
  });

  it('a listed loopback address is reachable (the only way to allow one)', async () => {
    const port = await begin(['127.0.0.1']);
    expect((await viaProxy(port, `http://127.1:${stagingPort}/`)).status).toBe(200);
  });

  it('wildcards cover subdomains only; deny wins; case, trailing dot and IDNA are normalised', async () => {
    const before = prodHits;
    const anyLoopback = async () => '127.0.0.1';
    const port = await begin(['*.qa.test', '127.0.0.1'], ['prod.qa.test'], anyLoopback);
    expect((await viaProxy(port, `http://STAGING.qa.test.:${stagingPort}/`)).status).toBe(200);
    expect((await viaProxy(port, `http://xn--bcher-kva.qa.test:${stagingPort}/`)).status).toBe(200); // browsers send punycode
    expect((await viaProxy(port, `http://qa.test:${stagingPort}/`)).status).toBe(403);
    expect((await viaProxy(port, `http://evilqa.test:${stagingPort}/`)).status).toBe(403);
    expect((await viaProxy(port, `http://PROD.qa.test.:${prodPort}/`)).status).toBe(403);
    expect(prodHits).toBe(before);
    expect(log.map((d) => `${d.host} ${d.decision}`)).toEqual([
      'staging.qa.test allow',
      'xn--bcher-kva.qa.test allow',
      'qa.test deny',
      'evilqa.test deny',
      'prod.qa.test deny',
    ]);
  });
});
