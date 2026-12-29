import { describe, expect, it } from 'vitest';
import {
  AUTH_TEXT_401,
  AUTH_TEXT_403,
  BILLING_TEXT,
  BILLING_TEXT_402,
  CONTEXT_TEXT,
  HttpClient,
  MAX_BODY_BYTES,
  REDIRECT_TEXT,
  checkBaseUrl,
  checkPathModelId,
  classifyHttpError,
  networkError,
  providerMessage,
  requestIdOf,
  scrubSecret,
  type FetchLike,
  type HttpLogEntry,
  type HttpRequest,
} from './http';
import { AuthError, QuotaError, RequestError, TransientError } from './types';

const KEY = 'sk-live-ABCDEFGHIJKLMNOPQRSTUV';
const URL_ = 'https://api.example.test/v1/chat/completions';

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

interface Sent {
  url: string;
  init: RequestInit;
}

/** A fetch that answers from a list of responders, recording what was sent. */
function scripted(...steps: ((init: RequestInit) => Response | Promise<Response>)[]): { fetch: FetchLike; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: FetchLike = async (url, init) => {
    sent.push({ url, init });
    const step = steps.shift();
    if (!step) throw new Error('no step left');
    return step(init);
  };
  return { fetch, sent };
}

function client(fetch: FetchLike, extra: { log?: HttpLogEntry[]; sleeps?: number[]; now?: number } = {}): HttpClient {
  return new HttpClient({
    fetch,
    userAgent: 'QA-Workbench/0.1.0',
    log: (e) => extra.log?.push(e),
    now: () => extra.now ?? 1_000_000,
    random: () => 0.5,
    sleep: async (ms) => {
      extra.sleeps?.push(ms);
    },
  });
}

function req(over: Partial<HttpRequest> = {}): HttpRequest {
  return {
    method: 'POST',
    url: URL_,
    headers: { authorization: `Bearer ${KEY}`, 'User-Agent': 'Chrome/156' },
    body: { model: 'm', messages: [] },
    secret: KEY,
    model: 'm',
    signal: new AbortController().signal,
    ...over,
  };
}

function classify(status: number, body: unknown, headers: Record<string, string> = {}) {
  return classifyHttpError({ status, headers: new Headers(headers), body, secret: KEY, host: 'api.example.test', now: 1_000_000 });
}

describe('checkBaseUrl / checkPathModelId', () => {
  it('accepts https and loopback http, trimming trailing slashes and keeping the path', () => {
    expect(checkBaseUrl('https://api.example.test/v1/')).toBe('https://api.example.test/v1');
    expect(checkBaseUrl(' http://localhost:11434/v1 ')).toBe('http://localhost:11434/v1');
    expect(checkBaseUrl('http://127.0.0.1:1234')).toBe('http://127.0.0.1:1234');
    expect(checkBaseUrl('http://[::1]:8080/v1')).toBe('http://[::1]:8080/v1');
  });

  it('refuses other schemes, remote http, user info, query and fragment', () => {
    for (const bad of ['ftp://x.test', 'http://api.example.test', 'https://u:p@x.test', 'https://x.test/v1?key=1', 'https://x.test/#a', 'https://x.test/?', 'not a url', 'file:///etc']) {
      expect(() => checkBaseUrl(bad), bad).toThrow(RequestError);
    }
  });

  it('checks model ids that go into a URL path', () => {
    expect(checkPathModelId('gemini-3.1-pro_preview')).toBe('gemini-3.1-pro_preview');
    for (const bad of ['../x', 'a/b', '-a', '', 'a b', 'a?x', 'x'.repeat(101)]) expect(() => checkPathModelId(bad), bad).toThrow(RequestError);
  });
});

describe('scrubSecret / providerMessage', () => {
  it('replaces the key and any 8+ character piece of it', () => {
    expect(scrubSecret(`key ${KEY} and again ${KEY}.`, KEY)).toBe('key *** and again ***.');
    expect(scrubSecret('partial ABCDEFGHIJ here', KEY)).toBe('partial *** here');
    expect(scrubSecret('short ABCDEFG stays', KEY)).toBe('short ABCDEFG stays');
    expect(scrubSecret('anything', null)).toBe('anything');
    expect(scrubSecret('anything at all', 'short')).toBe('anything at all');
  });

  it('cleans control characters, scrubs before cutting, and cuts to 200 characters', () => {
    expect(providerMessage(`bad\nkey\t${KEY}`, KEY)).toBe('bad key ***');
    const long = `${'x'.repeat(195)}${KEY}`;
    const out = providerMessage(long, KEY);
    expect(out).toBe(`${'x'.repeat(195)}***`);
    expect(providerMessage('y'.repeat(500), KEY)).toHaveLength(200);
  });
});

describe('classifyHttpError', () => {
  it('uses fixed texts for 401, 403 and 402, never the provider message', () => {
    const a = classify(401, { error: { message: `Incorrect API key provided: ${KEY}` } });
    expect(a).toBeInstanceOf(AuthError);
    expect(a.message).toBe(AUTH_TEXT_401);
    expect(classify(403, { error: { message: 'region' } }).message).toBe(AUTH_TEXT_403);
    const q = classify(402, { error: { message: 'pay' } });
    expect(q).toBeInstanceOf(QuotaError);
    expect([q.message, (q as QuotaError).retryable]).toEqual([BILLING_TEXT_402, false]);
  });

  it('treats billing and spend-limit codes as not retryable (OpenAI and Anthropic shapes)', () => {
    for (const body of [
      { error: { code: 'insufficient_quota', message: 'x' } },
      { error: { code: 'project_spend_limit_exceeded' } },
      { error: { code: 'organization_usage_limit_exceeded' } },
      { error: { code: 'credit_balance_exhausted' } },
      { type: 'error', error: { type: 'rate_limit_error', message: 'cap', details: { error_code: 'enforced_spend_limit_reached' } } },
    ]) {
      const e = classify(429, body, { 'retry-after': '5' });
      expect(e, JSON.stringify(body)).toBeInstanceOf(QuotaError);
      expect([e.message, (e as QuotaError).retryable]).toEqual([BILLING_TEXT, false]);
    }
  });

  it('treats other 429s as retryable and reads the delay headers', () => {
    const e = classify(429, { error: { code: 'rate_limit_exceeded', message: 'slow down' } }, { 'retry-after': '7' }) as QuotaError;
    expect([e.retryable, e.retryAfterMs, e.message]).toEqual([true, 7000, 'The provider is rate-limiting requests (HTTP 429): slow down']);
    expect((classify(429, {}, { 'retry-after-ms': '1500', 'retry-after': '9' }) as QuotaError).retryAfterMs).toBe(1500);
    const date = new Date(1_000_000 + 30_000).toUTCString();
    expect((classify(429, {}, { 'retry-after': date }) as QuotaError).retryAfterMs).toBeGreaterThanOrEqual(29_000);
    expect((classify(429, {}, { 'retry-after': 'soon' }) as QuotaError).retryAfterMs).toBeNull();
  });

  it('recognises context-length errors of each provider', () => {
    for (const [status, body] of [
      [400, { error: { code: 'context_length_exceeded', message: 'x' } }],
      [400, { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 250000 tokens > 200000 maximum' } }],
      [400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'The input token count exceeds the maximum number of tokens allowed' } }],
      [413, { type: 'error', error: { type: 'request_too_large', message: 'x' } }],
    ] as const) {
      const e = classify(status, body);
      expect(e, JSON.stringify(body)).toBeInstanceOf(RequestError);
      expect([e.message, (e as RequestError).reason]).toEqual([CONTEXT_TEXT, 'context']);
    }
  });

  it('maps server errors to TransientError and the rest to RequestError, with a scrubbed message', () => {
    for (const s of [408, 425, 500, 502, 503, 504, 529]) expect(classify(s, {}), String(s)).toBeInstanceOf(TransientError);
    const t = classify(503, { error: { code: 'server_is_overloaded', message: 'busy' } }, { 'retry-after': '2' }) as TransientError;
    expect([t.message, t.retryAfterMs, t.reason]).toEqual(['api.example.test answered HTTP 503: busy', 2000, 'server']);
    const r = classify(404, { error: { message: `model x not found for ${KEY}` } });
    expect(r).toBeInstanceOf(RequestError);
    expect(r.message).toBe('api.example.test answered HTTP 404: model x not found for ***');
    expect(classify(400, 'plain text error').message).toBe('api.example.test answered HTTP 400: plain text error');
    expect(classify(409, null).message).toBe('api.example.test answered HTTP 409');
  });
});

describe('networkError', () => {
  it('maps redirects and network codes to fixed texts', () => {
    expect(networkError(new Error("Attempted to redirect, but redirect policy was 'error'"), 'https://x.test').message).toBe(REDIRECT_TEXT);
    expect(networkError(new TypeError('fetch failed', { cause: new Error('unexpected redirect') }), 'https://x.test').message).toBe(REDIRECT_TEXT);
    const n = networkError(new Error('net::ERR_NAME_NOT_RESOLVED'), 'https://x.test');
    expect([n.message, (n as TransientError).reason]).toEqual(['Could not reach https://x.test (net::ERR_NAME_NOT_RESOLVED).', 'network']);
    const cause = Object.assign(new Error(`connect ECONNREFUSED with ${KEY}`), { code: 'ECONNREFUSED' });
    expect(networkError(new TypeError('fetch failed', { cause }), 'http://localhost:11434').message).toBe(
      'Could not reach http://localhost:11434 (ECONNREFUSED).',
    );
    expect(networkError('weird', 'https://x.test').message).toBe('Could not reach https://x.test (network error).');
  });
});

describe('HttpClient.send', () => {
  it('sends JSON with our user-agent, redirect:error, no credentials or cache', async () => {
    const s = scripted(() => json(200, { ok: true }));
    const res = await client(s.fetch).send(req());
    expect(res.json).toEqual({ ok: true });
    const { url, init } = s.sent[0]!;
    expect(url).toBe(URL_);
    expect([init.method, init.redirect, init.credentials, init.cache]).toEqual(['POST', 'error', 'omit', 'no-store']);
    expect(init.headers).toEqual({
      authorization: `Bearer ${KEY}`,
      'user-agent': 'QA-Workbench/0.1.0',
      accept: 'application/json',
      'content-type': 'application/json',
    });
    expect(init.body).toBe('{"model":"m","messages":[]}');
  });

  it('sends a GET without body or content-type', async () => {
    const s = scripted(() => json(200, { id: 'm' }));
    await client(s.fetch).send(req({ method: 'GET', body: undefined }));
    expect(s.sent[0]!.init.body).toBeUndefined();
    expect('content-type' in (s.sent[0]!.init.headers as Record<string, string>)).toBe(false);
  });

  it('logs host, model, status and duration, never the key or headers', async () => {
    const log: HttpLogEntry[] = [];
    await client(scripted(() => json(200, {})).fetch, { log }).send(req());
    expect(log).toEqual([{ host: 'api.example.test', model: 'm', status: 200, durationMs: 0, attempt: 1, outcome: 'ok' }]);
    await expect(client(scripted(() => json(401, { error: { message: KEY } })).fetch, { log }).send(req())).rejects.toBeInstanceOf(AuthError);
    expect(JSON.stringify(log)).not.toContain('ABCDEFGH');
    expect(log[1]).toMatchObject({ status: 401, outcome: 'error', errorKind: 'auth' });
  });

  it('uses the adapter classifier first and the generic one when it returns null', async () => {
    const special = new RequestError(400, 'special');
    const c = client(scripted(() => json(400, { a: 1 }), () => json(400, { a: 2 })).fetch);
    const classifyFn = (i: { body: unknown }) => ((i.body as { a: number }).a === 1 ? special : null);
    await expect(c.send(req({ classify: classifyFn }))).rejects.toBe(special);
    await expect(c.send(req({ classify: classifyFn }))).rejects.toThrow('api.example.test answered HTTP 400');
  });

  it('treats a non-JSON 2xx answer as unreadable', async () => {
    const c = client(scripted(() => new Response('<html>proxy login</html>', { status: 200 })).fetch);
    await expect(c.send(req())).rejects.toMatchObject({ kind: 'transient', reason: 'unreadable' });
  });

  it('refuses answers above 16 MB, by header or while streaming', async () => {
    const declared = () => new Response('{}', { status: 200, headers: { 'content-length': String(MAX_BODY_BYTES + 1) } });
    await expect(client(scripted(declared).fetch).send(req())).rejects.toThrow('larger than 16 MB');
    const chunk = new Uint8Array(1024 * 1024);
    let sentChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        sentChunks++;
        if (sentChunks > 17) ctrl.close();
        else ctrl.enqueue(chunk);
      },
    });
    await expect(client(scripted(() => new Response(stream, { status: 200 })).fetch).send(req())).rejects.toBeInstanceOf(RequestError);
    expect(sentChunks).toBeLessThanOrEqual(18);
  });

  it('maps network failures and redirects to fixed texts', async () => {
    const fail = (e: unknown): FetchLike => async () => {
      throw e;
    };
    await expect(client(fail(new Error("Attempted to redirect, but redirect policy was 'error'"))).send(req())).rejects.toThrow(REDIRECT_TEXT);
    await expect(client(fail(new Error(`net::ERR_CONNECTION_RESET ${KEY}`))).send(req())).rejects.toThrow(
      'Could not reach https://api.example.test (net::ERR_CONNECTION_RESET).',
    );
  });

  it('times out with a TransientError and cancels at once on the job signal', async () => {
    const hang: FetchLike = (_u, init) =>
      new Promise((_r, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    await expect(client(hang).send(req({ timeoutMs: 20 }))).rejects.toMatchObject({ kind: 'transient', reason: 'timeout' });
    const job = new AbortController();
    const p = client(hang).send(req({ signal: job.signal }));
    job.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('HttpClient.request (retry policy)', () => {
  const t503 = () => json(503, {});

  it('retries transient errors 4 times with backoff 2, 4, 8, 16 s, then gives up', async () => {
    const sleeps: number[] = [];
    const s = scripted(t503, t503, t503, t503, t503);
    await expect(client(s.fetch, { sleeps }).request(req())).rejects.toBeInstanceOf(TransientError);
    expect(s.sent).toHaveLength(5);
    expect(sleeps).toEqual([2000, 4000, 8000, 16000]);
  });

  it('succeeds after a retry and uses the provider delay when given', async () => {
    const sleeps: number[] = [];
    const s = scripted(() => json(429, {}, { 'retry-after': '3' }), () => json(200, { ok: 1 }));
    const res = await client(s.fetch, { sleeps }).request(req());
    expect([res.json, sleeps]).toEqual([{ ok: 1 }, [3000]]);
  });

  it('does not retry auth, request, billing or x-should-retry:false errors', async () => {
    for (const step of [
      () => json(401, {}),
      () => json(400, {}),
      () => json(429, { error: { code: 'insufficient_quota' } }),
      () => json(503, {}, { 'x-should-retry': 'false' }),
    ]) {
      const s = scripted(step, () => json(200, {}));
      await expect(client(s.fetch).request(req())).rejects.toBeDefined();
      expect(s.sent).toHaveLength(1);
    }
  });

  it('retries a timed-out request only once', async () => {
    let calls = 0;
    const hang: FetchLike = (_u, init) => {
      calls++;
      return new Promise((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    };
    await expect(client(hang).request(req({ timeoutMs: 10 }))).rejects.toMatchObject({ reason: 'timeout' });
    expect(calls).toBe(2);
  });

  it('retries an unreadable answer once, then fails as a request error', async () => {
    const html = () => new Response('<html>', { status: 200 });
    const s = scripted(html, html, html);
    await expect(client(s.fetch).request(req())).rejects.toBeInstanceOf(RequestError);
    expect(s.sent).toHaveLength(2);
  });

  it('parks the job when the next wait would pass the 5-minute cap', async () => {
    const s = scripted(() => json(429, { error: { message: 'slow' } }, { 'retry-after': '600' }));
    const err = (await client(s.fetch, { now: 5_000 }).request(req()).catch((e: unknown) => e)) as QuotaError;
    expect(err).toBeInstanceOf(QuotaError);
    expect([err.retryable, err.retryAfterMs, err.resetsAt]).toEqual([false, 600_000, 605_000]);
    expect(err.message).toMatch(/wait about 10 min; the job is paused/);
  });

  it('shares the waiting cap across the requests of one round', async () => {
    const budget = { waitedMs: 0 };
    const sleeps: number[] = [];
    const c = client(scripted(() => json(429, {}, { 'retry-after': '200' }), () => json(200, {}), () => json(429, {}, { 'retry-after': '200' })).fetch, { sleeps });
    await c.request(req(), budget);
    expect(budget.waitedMs).toBe(200_000);
    await expect(c.request(req(), budget)).rejects.toMatchObject({ kind: 'quota', retryable: false });
    expect(sleeps).toEqual([200_000]);
  });

  it('stops waiting when the job is cancelled during a retry wait', async () => {
    const job = new AbortController();
    const c = new HttpClient({
      fetch: scripted(t503, t503).fetch,
      userAgent: 'ua',
      random: () => 0.5,
      sleep: async () => {
        job.abort();
        throw new DOMException('aborted', 'AbortError');
      },
    });
    await expect(c.request(req({ signal: job.signal }))).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('waits for real with the default sleep and honours an abort during it', async () => {
    const job = new AbortController();
    const c = new HttpClient({ fetch: scripted(() => json(429, {}, { 'retry-after-ms': '50' }), () => json(200, { ok: 2 })).fetch, userAgent: 'ua' });
    expect((await c.request(req())).json).toEqual({ ok: 2 });
    const c2 = new HttpClient({ fetch: scripted(() => json(429, {}, { 'retry-after': '30' })).fetch, userAgent: 'ua' });
    const p = c2.request(req({ signal: job.signal }));
    setTimeout(() => job.abort(), 20);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('requestIdOf', () => {
  it('takes request-id, then x-request-id, and only when it looks like an id', () => {
    expect(requestIdOf(new Headers({ 'request-id': 'req_011CabC' }))).toBe('req_011CabC');
    expect(requestIdOf(new Headers({ 'x-request-id': 'abc-123' }))).toBe('abc-123');
    expect(requestIdOf(new Headers({ 'request-id': 'id with spaces; key=x' }))).toBeNull();
    expect(requestIdOf(new Headers({ 'request-id': 'a'.repeat(129) }))).toBeNull();
    expect(requestIdOf(new Headers())).toBeNull();
  });
});
