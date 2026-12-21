// GuardProxy engine (C-09a, design §3.3, verified in spike S-06). Runs inside the guard utilityProcess.
// - One scope per run / agent job; one listener per consumer (Playwright worker, agent browser), each on
//   127.0.0.1 with an ephemeral port. Attribution is by port, so no proxy authentication is needed.
// - Handles absolute-form HTTP, CONNECT tunnels (HTTPS, anything over TLS) and HTTP upgrades (WebSocket).
//   Everything else is refused: origin-form requests (the listener is not a web server) and absolute
//   https:// URIs (browsers tunnel HTTPS with CONNECT; the guard never originates TLS).
// - Every host is canonicalised first (guardRules.normalizeHost: lower case, IDNA, IPv4 shorthand);
//   an invalid host is denied. The canonical host goes through `decide` (default guardRules.decideHost:
//   exact or "*." suffix, IP literals only if listed, deny wins, anything else denied). For an allowed
//   host the resolved address goes through `checkAddress` (default guardRules.checkUpstream: no
//   loopback/private/link-local upstream unless listed), and the guard connects to exactly that address.
// - Fail closed: if this process dies, its listeners vanish and browsers get ERR_PROXY_CONNECTION_FAILED
//   with no direct fallback (S-06 f); the main process stops the run (GuardService).
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { checkUpstream, decideHost, normalizeHost } from './guardRules';

export type RequestKind = 'http' | 'connect' | 'websocket';
export interface Decision {
  scope: string;
  port: number;
  host: string;
  targetPort: number;
  kind: RequestKind;
  decision: 'allow' | 'deny';
  reason?: string;
  ts: number;
}

export interface ScopeOptions {
  scope: string;
  allow: string[];
  deny: string[];
  /** Number of listeners (one per consumer). */
  listeners: number;
}

export interface ScopeSummary {
  hostsContacted: string[];
  blocked: { host: string; kind: RequestKind; count: number }[];
}

export interface GuardCoreOptions {
  /** Host decision for a canonical host. Default: guardRules.decideHost. */
  decide?: (host: string, scope: { allow: string[]; deny: string[] }) => { allow: boolean; reason?: string };
  /** Resolve a host to its addresses, in preference order (default: DNS, all addresses). */
  resolve?: (host: string) => Promise<string | string[]>;
  /** Refuse a resolved address; return a reason to refuse. Default: guardRules.checkUpstream. */
  checkAddress?: (address: string, host: string, scope: { allow: string[]; deny: string[] }) => string | null;
  onDecision?: (d: Decision) => void;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
}

const HOP_BY_HOP = ['connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,80}$/;
const MAX_LISTENERS = 32;

export const blockedMessage = (host: string) => `Blocked by production guard: ${host}`;
/** The host as the QA should see it: canonical (punycode, dotted IPv4) when valid. */
const shownHost = (h: string) => normalizeHost(h) ?? h.replace(/[^\x21-\x7e]/g, '?').slice(0, 253);

interface Scope {
  opts: ScopeOptions;
  servers: http.Server[];
  sockets: Set<Duplex>;
  contacted: Set<string>;
  blocked: Map<string, { host: string; kind: RequestKind; count: number }>;
}

export class GuardCore {
  private readonly scopes = new Map<string, Scope>();

  constructor(private readonly o: GuardCoreOptions = {}) {}

  async start(opts: ScopeOptions): Promise<{ ports: number[] }> {
    if (!SCOPE_RE.test(opts.scope)) throw new Error('invalid scope');
    if (this.scopes.has(opts.scope)) throw new Error(`scope ${opts.scope} is already running`);
    if (!Number.isInteger(opts.listeners) || opts.listeners < 1 || opts.listeners > MAX_LISTENERS) throw new Error('invalid listener count');
    const scope: Scope = { opts: { ...opts, allow: [...opts.allow], deny: [...opts.deny] }, servers: [], sockets: new Set(), contacted: new Set(), blocked: new Map() };
    this.scopes.set(opts.scope, scope);
    try {
      const ports: number[] = [];
      for (let i = 0; i < opts.listeners; i++) {
        const server = this.listener(scope);
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => resolve());
        });
        scope.servers.push(server);
        ports.push((server.address() as net.AddressInfo).port);
      }
      return { ports };
    } catch (e) {
      await this.stop(opts.scope);
      throw e;
    }
  }

  /** Close the scope's listeners and every open connection; returns what the scope did. */
  async stop(scopeName: string): Promise<ScopeSummary> {
    const s = this.scopes.get(scopeName);
    if (!s) return { hostsContacted: [], blocked: [] };
    this.scopes.delete(scopeName);
    for (const sock of s.sockets) sock.destroy();
    await Promise.all(s.servers.map((srv) => new Promise((r) => srv.close(() => r(undefined)))));
    return { hostsContacted: [...s.contacted].sort(), blocked: [...s.blocked.values()] };
  }

  scopeNames(): string[] {
    return [...this.scopes.keys()];
  }

  private listener(scope: Scope): http.Server {
    const server = http.createServer({ requestTimeout: 0, headersTimeout: 30_000 });
    const port = () => (server.address() as net.AddressInfo | null)?.port ?? 0;
    const track = (sock: Duplex) => {
      scope.sockets.add(sock);
      sock.once('close', () => scope.sockets.delete(sock));
    };
    server.on('connection', (sock) => {
      track(sock);
      sock.setTimeout(this.o.idleTimeoutMs ?? 120_000, () => sock.destroy());
    });

    // Absolute-form HTTP through the proxy.
    server.on('request', (req, res) => {
      const target = parseAbsolute(req.url);
      if (!target) return refuse(res, 400, 'The guard proxy only accepts proxy requests for http:// URLs.');
      void this.allowAndResolve(scope, port(), target.host, target.port, 'http').then((r) => {
        if (!r.ok) return refuse(res, 403, blockedMessage(shownHost(target.host)));
        const up = http.request({
          host: r.address, port: target.port, method: req.method, path: target.path,
          headers: { ...cleanHeaders(req.headers), host: target.hostHeader }, setHost: false, timeout: this.o.connectTimeoutMs ?? 15_000,
        });
        up.on('response', (ur) => {
          res.writeHead(ur.statusCode ?? 502, cleanHeaders(ur.headers));
          ur.pipe(res);
        });
        up.on('timeout', () => up.destroy(new Error('upstream timeout')));
        up.on('error', () => (res.headersSent ? res.destroy() : refuse(res, 502, `Upstream ${target.host} did not answer.`)));
        req.pipe(up);
      });
    });

    // CONNECT host:port (HTTPS and other TLS).
    server.on('connect', (req: http.IncomingMessage, sock: Duplex, head: Buffer) => {
      track(sock);
      const t = parseAuthority(req.url ?? '');
      if (!t) return rawRefuse(sock, 400, 'bad CONNECT target');
      void this.allowAndResolve(scope, port(), t.host, t.port, 'connect').then((r) => {
        if (!r.ok) return rawRefuse(sock, 403, blockedMessage(shownHost(t.host)));
        const up = net.connect({ host: r.address, port: t.port, timeout: this.o.connectTimeoutMs ?? 15_000 });
        track(up);
        up.once('connect', () => {
          up.setTimeout(0);
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) up.write(head);
          up.pipe(sock);
          sock.pipe(up);
        });
        up.once('timeout', () => up.destroy());
        up.once('error', () => (sock.writable ? rawRefuse(sock, 502, `Upstream ${t.host} did not answer.`) : sock.destroy()));
        up.once('close', () => sock.destroy());
        sock.once('close', () => up.destroy());
        sock.on('error', () => up.destroy());
      });
    });

    // Upgrade (WebSocket over http://).
    server.on('upgrade', (req: http.IncomingMessage, sock: Duplex, head: Buffer) => {
      track(sock);
      const target = parseAbsolute(req.url);
      if (!target) return rawRefuse(sock, 400, 'bad upgrade target');
      void this.allowAndResolve(scope, port(), target.host, target.port, 'websocket').then((r) => {
        if (!r.ok) return rawRefuse(sock, 403, blockedMessage(shownHost(target.host)));
        const up = net.connect({ host: r.address, port: target.port, timeout: this.o.connectTimeoutMs ?? 15_000 });
        track(up);
        up.once('connect', () => {
          up.setTimeout(0);
          // Re-send the request line and headers (Upgrade and Connection kept: they are the point here).
          const headers = { ...cleanHeaders(req.headers), host: target.hostHeader, connection: 'Upgrade', upgrade: String(req.headers.upgrade ?? '') };
          let raw = `${req.method} ${target.path} HTTP/1.1\r\n`;
          for (const [k, v] of Object.entries(headers)) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) raw += `${k}: ${x}\r\n`;
          up.write(raw + '\r\n');
          if (head.length) up.write(head);
          up.pipe(sock);
          sock.pipe(up);
        });
        up.once('timeout', () => up.destroy());
        up.once('error', () => (sock.writable ? rawRefuse(sock, 502, `Upstream ${target.host} did not answer.`) : sock.destroy()));
        up.once('close', () => sock.destroy());
        sock.once('close', () => up.destroy());
        sock.on('error', () => up.destroy());
      });
    });
    server.on('clientError', (_e, sock) => rawRefuse(sock, 400, 'bad request'));
    return server;
  }

  /** Decide the host, then resolve and check the address. Records the decision. */
  private async allowAndResolve(scope: Scope, port: number, rawHost: string, targetPort: number, kind: RequestKind): Promise<{ ok: true; address: string } | { ok: false }> {
    const rules = { allow: scope.opts.allow, deny: scope.opts.deny };
    // Decide, resolve, log and report on the canonical host only.
    const host = shownHost(rawHost);
    const record = (decision: 'allow' | 'deny', reason?: string) => {
      const d: Decision = { scope: scope.opts.scope, port, host, targetPort, kind, decision, reason, ts: Date.now() };
      if (decision === 'allow') scope.contacted.add(host);
      else {
        const key = `${kind}:${host}`;
        const b = scope.blocked.get(key) ?? { host, kind, count: 0 };
        b.count++;
        scope.blocked.set(key, b);
      }
      try {
        this.o.onDecision?.(d);
      } catch {
        // logging never changes a decision
      }
    };
    if (!this.scopes.has(scope.opts.scope)) return { ok: false }; // stopped meanwhile
    if (normalizeHost(rawHost) === null) {
      record('deny', 'invalid host');
      return { ok: false };
    }
    const verdict = (this.o.decide ?? decideHost)(host, rules);
    if (!verdict.allow) {
      record('deny', verdict.reason);
      return { ok: false };
    }
    let addresses: string[];
    try {
      const r = await (this.o.resolve ?? defaultResolve)(host);
      addresses = Array.isArray(r) ? r : [r];
    } catch {
      addresses = [];
    }
    if (addresses.length === 0) {
      record('deny', 'could not resolve');
      return { ok: false };
    }
    // Connect to the first address that passes the check, and only to that one (no second lookup).
    let firstRefusal: string | null = null;
    for (const address of addresses) {
      const refused = (this.o.checkAddress ?? checkUpstream)(address, host, rules);
      if (!refused) {
        record('allow');
        return { ok: true, address };
      }
      firstRefusal ??= refused;
    }
    record('deny', firstRefusal ?? 'refused');
    return { ok: false };
  }
}

async function defaultResolve(host: string): Promise<string[]> {
  return (await dnsLookup(host, { all: true })).map((a) => a.address);
}

function parseAbsolute(url: string | undefined): { host: string; port: number; path: string; hostHeader: string } | null {
  if (!url || !/^http:\/\//i.test(url)) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.username || u.password) return null; // credentials in proxy URLs are refused
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return { host, port: Number(u.port) || 80, path: `${u.pathname}${u.search}`, hostHeader: u.host };
}

function parseAuthority(a: string): { host: string; port: number } | null {
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:[\]\s/@]+):(\d{1,5})$/.exec(a);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1]!.replace(/^\[|\]$/g, '').toLowerCase(), port };
}

function cleanHeaders(h: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const named = String(h.connection ?? '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && !HOP_BY_HOP.includes(k) && !named.includes(k)) out[k] = v;
  return out;
}

function refuse(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-QAWB-Guard': status === 403 ? 'blocked' : 'error', Connection: 'close' });
  res.end(message);
}

function rawRefuse(sock: Duplex, status: number, message: string): void {
  if (!sock.writable) return void sock.destroy();
  const text = { 400: 'Bad Request', 403: 'Forbidden', 502: 'Bad Gateway' }[status] ?? 'Error';
  sock.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain; charset=utf-8\r\nX-QAWB-Guard: ${status === 403 ? 'blocked' : 'error'}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
}
