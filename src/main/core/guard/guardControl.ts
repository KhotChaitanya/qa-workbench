// Control channel of one guard scope (C-09d, design §3.3). The Playwright fixture in the test runner
// tells the guard which test runs on which worker port, waits for late requests before a test ends,
// and asks which hosts were blocked during a test.
//
// - One small HTTP server per scope, on 127.0.0.1 with an ephemeral port; JSON over POST only.
// - Every call carries `Authorization: Bearer <token>`; the token is 32 random bytes made per scope,
//   compared in constant time, and never logged.
// - Browser requests are refused outright: anything with an Origin or Sec-Fetch-Site header, or not
//   `application/json` (a page cannot send that cross-origin, nor the Authorization header, without a
//   CORS preflight this server never answers). The proxy also refuses to connect to the guard's own
//   ports (GuardCore), and browsers reach loopback only through the proxy (bypass `<-loopback>`).
//
// Calls:
//   POST /current-test {port, testId|null} -> {}
//   POST /flush        {port}              -> {settled}
//   POST /blocks       {testId}            -> {hosts}
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';

export interface ControlHandlers {
  setCurrentTest(port: number, testId: string | null): void;
  flush(port: number): Promise<{ settled: boolean }>;
  blocksFor(testId: string): string[];
}

const MAX_BODY = 4096;
const TEST_ID_RE = /^[\x20-\x7e]{1,300}$/;

export const newControlToken = (): string => randomBytes(32).toString('base64url');

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        // Stop keeping it; the rest is discarded (bounded by requestTimeout) and the 413 still goes out.
        chunks.length = 0;
        reject(new HttpError(413, 'body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'body must be a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

const portOf = (b: Record<string, unknown>): number => {
  const p = b.port;
  if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 65535) throw new HttpError(400, 'port must be a port number');
  return p;
};

const testIdOf = (b: Record<string, unknown>, nullable: boolean): string | null => {
  const t = b.testId;
  if (t === null && nullable) return null;
  if (typeof t !== 'string' || !TEST_ID_RE.test(t)) throw new HttpError(400, 'testId must be 1-300 printable characters');
  return t;
};

/** Start the control server for one scope; resolves once it listens. */
export async function startControlServer(token: string, h: ControlHandlers): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(JSON.stringify(body));
    };
    void (async () => {
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) throw new HttpError(403, 'browser requests are refused');
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !sameToken(auth.slice(7), token)) throw new HttpError(401, 'bad token');
      if (req.method !== 'POST') throw new HttpError(405, 'POST only');
      if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'application/json only');
      const body = await readJson(req);
      switch (req.url) {
        case '/current-test':
          h.setCurrentTest(portOf(body), testIdOf(body, true));
          return send(200, {});
        case '/flush':
          return send(200, await h.flush(portOf(body)));
        case '/blocks':
          return send(200, { hosts: h.blocksFor(testIdOf(body, false) as string) });
        default:
          throw new HttpError(404, 'unknown call');
      }
    })().catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      // RangeError = a bad argument from the caller (e.g. a port that is not in this scope).
      send(e instanceof HttpError ? e.status : e instanceof RangeError ? 400 : 500, { error: e instanceof Error ? e.message : 'error' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return { server, port: (server.address() as net.AddressInfo).port };
}
