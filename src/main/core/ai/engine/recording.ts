// Recorded provider exchanges for adapter tests (design §6, UA-00).
//
// A recording is one request/response pair, captured by the dev script
// scripts/ai-record.mjs and stored as a JSON fixture. Tests replay them
// through an injected fetch, so adapters run against real provider answers
// without a key or a network.
//
// This module has no imports on purpose: the dev script loads it directly
// with Node's type stripping, and only erasable TypeScript syntax is used.

export const RECORDING_SCHEMA = 1;

export type HttpMethod = 'GET' | 'POST';

export interface RecordedRequest {
  method: HttpMethod;
  url: string;
  headers: Record<string, string>;
  /** Parsed JSON body, or null for a GET. */
  body: unknown;
}

export interface RecordedResponse {
  status: number;
  headers: Record<string, string>;
  /** Parsed JSON when the provider sent JSON, otherwise the raw text. */
  body: unknown;
}

export interface Recording {
  schema: typeof RECORDING_SCHEMA;
  label: string;
  recordedAt: string;
  model: string;
  request: RecordedRequest;
  response: RecordedResponse;
}

export const REDACTED = '[redacted]';

/** Request headers that carry credentials; dropped from every recording. */
const SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cookie',
]);

/** Response headers the adapters read; everything else is dropped. */
const KEPT_RESPONSE_HEADERS = new Set([
  'content-type',
  'retry-after',
  'retry-after-ms',
  'x-should-retry',
  'request-id',
  'x-request-id',
]);
const KEPT_RESPONSE_HEADER_PREFIXES = ['x-ratelimit-', 'anthropic-ratelimit-'];

/** URL query parameters that can carry a key (Gemini accepts `?key=`). */
const SECRET_QUERY_PARAMS = ['key', 'api_key', 'api-key'];

/** Shorter values are not treated as secrets: replacing them would mangle ordinary text. */
const MIN_SECRET_LENGTH = 8;

function lowerKeys(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

function replaceAll(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= MIN_SECRET_LENGTH) out = out.split(s).join(REDACTED);
  return out;
}

function scrubValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return replaceAll(value, secrets);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, secrets));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[replaceAll(k, secrets)] = scrubValue(v, secrets);
    return out;
  }
  return value;
}

function scrubUrl(url: string, secrets: readonly string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return replaceAll(url, secrets);
  }
  parsed.username = '';
  parsed.password = '';
  for (const name of SECRET_QUERY_PARAMS) if (parsed.searchParams.has(name)) parsed.searchParams.set(name, REDACTED);
  return replaceAll(parsed.toString(), secrets);
}

function keepResponseHeader(name: string): boolean {
  return KEPT_RESPONSE_HEADERS.has(name) || KEPT_RESPONSE_HEADER_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * Returns a copy of the recording with credentials removed: secret request
 * headers dropped, response headers cut to the ones adapters read, key-like
 * query parameters and URL user info cleared, and every occurrence of each
 * secret replaced in all strings (keys included). Then checks the result.
 */
export function scrubRecording(recording: Recording, secrets: readonly string[]): Recording {
  const reqHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(lowerKeys(recording.request.headers))) {
    if (!SECRET_HEADERS.has(k)) reqHeaders[k] = replaceAll(v, secrets);
  }
  const resHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(lowerKeys(recording.response.headers))) {
    if (keepResponseHeader(k)) resHeaders[k] = replaceAll(v, secrets);
  }
  const scrubbed: Recording = {
    schema: RECORDING_SCHEMA,
    label: replaceAll(recording.label, secrets),
    recordedAt: recording.recordedAt,
    model: replaceAll(recording.model, secrets),
    request: {
      method: recording.request.method,
      url: scrubUrl(recording.request.url, secrets),
      headers: reqHeaders,
      body: scrubValue(recording.request.body, secrets),
    },
    response: {
      status: recording.response.status,
      headers: resHeaders,
      body: scrubValue(recording.response.body, secrets),
    },
  };
  assertNoSecret(scrubbed, secrets);
  return scrubbed;
}

/** Throws if any secret still appears anywhere in the serialised value. */
export function assertNoSecret(value: unknown, secrets: readonly string[]): void {
  const text = JSON.stringify(value);
  for (const s of secrets) {
    if (s.length >= MIN_SECRET_LENGTH && (text.includes(s) || text.includes(JSON.stringify(s).slice(1, -1)))) {
      throw new Error('a secret is still present in the recording');
    }
  }
}

function isRecordedRequest(v: unknown): v is RecordedRequest {
  if (v === null || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (r.method === 'GET' || r.method === 'POST') && typeof r.url === 'string' && isStringRecord(r.headers) && 'body' in r;
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
}

/** Validates a parsed fixture file; throws with the reason when it is not a recording. */
export function parseRecording(value: unknown): Recording {
  if (value === null || typeof value !== 'object') throw new Error('recording: not an object');
  const r = value as Record<string, unknown>;
  if (r.schema !== RECORDING_SCHEMA) throw new Error(`recording: unsupported schema ${String(r.schema)}`);
  if (typeof r.label !== 'string' || typeof r.recordedAt !== 'string' || typeof r.model !== 'string') {
    throw new Error('recording: label, recordedAt and model must be strings');
  }
  if (!isRecordedRequest(r.request)) throw new Error('recording: bad request');
  const res = r.response as Record<string, unknown> | null;
  if (res === null || typeof res !== 'object' || typeof res.status !== 'number' || !isStringRecord(res.headers) || !('body' in res)) {
    throw new Error('recording: bad response');
  }
  return value as Recording;
}

export interface ReplayCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The sent body parsed as JSON when possible, otherwise the raw string; null when none. */
  body: unknown;
}

export interface ReplayFetch {
  fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
  /** Every request the code under test sent, in order (for golden request checks). */
  readonly calls: ReplayCall[];
  /** Number of recordings not yet served. */
  remaining(): number;
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function parseBody(body: RequestInit['body']): unknown {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'string') throw new Error('replay fetch: only string bodies are supported');
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

function stripSecretQuery(url: string): string {
  const parsed = new URL(url);
  for (const name of SECRET_QUERY_PARAMS) if (parsed.searchParams.has(name)) parsed.searchParams.set(name, REDACTED);
  return parsed.toString();
}

/**
 * A fetch that serves the recordings in order. Each request must match the
 * next recording's method and URL (key-like query parameters compared as
 * redacted); otherwise it throws, so a test fails instead of silently
 * receiving the wrong answer. Honours an already-aborted signal.
 */
export function createReplayFetch(recordings: readonly Recording[]): ReplayFetch {
  const queue = [...recordings];
  const calls: ReplayCall[] = [];
  const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url, headers: headersOf(init), body: parseBody(init?.body) });
    const next = queue.shift();
    if (!next) throw new Error(`replay fetch: no recording left for ${method} ${url}`);
    const comparable = stripSecretQuery(url);
    if (next.request.method !== method || next.request.url !== comparable) {
      throw new Error(`replay fetch: expected ${next.request.method} ${next.request.url}, got ${method} ${comparable}`);
    }
    const text = typeof next.response.body === 'string' ? next.response.body : JSON.stringify(next.response.body);
    return new Response(text, { status: next.response.status, headers: next.response.headers });
  };
  return { fetch: fetchImpl, calls, remaining: () => queue.length };
}
