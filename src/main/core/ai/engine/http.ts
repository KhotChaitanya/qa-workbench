// HttpClient for the provider adapters (design §3.2).
//
// One request path for every API adapter: URL rules, timeouts, a body cap,
// error classification, one retry policy, and a key scrubber. The fetch is
// injected: production passes `session.fromPartition('qawb-ai').fetch`
// (S-U1), tests pass a replay fetch. Nothing here logs headers, bodies or
// the key.

import { AuthError, ProviderError, QuotaError, RequestError, TransientError } from './types';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

// ---- URL rules -------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * Validates a profile's base URL: `https:` (or `http:` to loopback), no user
 * info, query or fragment. Returns it without a trailing slash; throws
 * RequestError with a text for the Settings screen.
 */
export function checkBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RequestError(0, 'The base URL is not a valid URL.');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new RequestError(0, 'The base URL must start with https:// (http:// only for a server on this computer).');
  }
  if (url.username || url.password) throw new RequestError(0, 'The base URL must not contain a user name or password.');
  if (url.search || url.hash || raw.includes('?') || raw.includes('#')) {
    throw new RequestError(0, 'The base URL must not contain a query (?) or fragment (#).');
  }
  return url.toString().replace(/\/+$/, '');
}

/** Model ids that go into a URL path (Gemini) must match this (G3 m3). */
export const PATH_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function checkPathModelId(model: string): string {
  if (!PATH_MODEL_ID.test(model)) throw new RequestError(0, 'The model id may only contain letters, digits, dots, hyphens and underscores.');
  return model;
}

// ---- Key scrubber ----------------------------------------------------------

export const SCRUBBED = '***';
const MIN_SCRUB = 8;

/**
 * Replaces every occurrence of the key, and of any 8+ character piece of it,
 * with `***` (G3 M3). A provider that echoes part of a key in its error text
 * cannot leak it through our messages.
 */
export function scrubSecret(text: string, secret: string | null): string {
  if (!secret || secret.length < MIN_SCRUB || text.length < MIN_SCRUB) return text;
  const grams = new Set<string>();
  for (let i = 0; i + MIN_SCRUB <= secret.length; i++) grams.add(secret.slice(i, i + MIN_SCRUB));
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (i + MIN_SCRUB <= text.length && grams.has(text.slice(i, i + MIN_SCRUB))) {
      let end = i + MIN_SCRUB;
      while (end < text.length && secret.includes(text.slice(i, end + 1))) end++;
      out += SCRUBBED;
      i = end;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

const MAX_PROVIDER_MESSAGE = 200;

/** A provider message as shown to the QA: control characters removed, scrubbed, cut to 200 characters. */
export function providerMessage(text: string, secret: string | null): string {
  // Scrub before cutting so a key split by the cut is still found whole.
  // eslint-disable-next-line no-control-regex
  const clean = scrubSecret(text.slice(0, 4000).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), secret);
  return clean.length > MAX_PROVIDER_MESSAGE ? `${clean.slice(0, MAX_PROVIDER_MESSAGE - 1)}…` : clean;
}

// ---- Error classification --------------------------------------------------

export const AUTH_TEXT_401 = 'The provider rejected the API key (HTTP 401). Check the key in Settings.';
export const AUTH_TEXT_403 = 'The provider refused access (HTTP 403). The key may not be allowed to use this model, or the service is not available in your region.';
export const BILLING_TEXT_402 = 'The provider account has no credit left (HTTP 402). Add credit at the provider or choose another AI profile.';
export const BILLING_TEXT = 'The provider account has reached its billing or spend limit. Check the account at the provider or choose another AI profile.';
export const RATE_TEXT = 'The provider is rate-limiting requests (HTTP 429)';
export const CONTEXT_TEXT =
  "The model's context window is too small for this task. Choose a model with a larger context or raise its context setting.";
export const REDIRECT_TEXT = 'The provider answered with a redirect. Check the base URL.';

/** Error codes that mean money, not speed: never retried (S-U4, S-U5). */
const BILLING_CODES = new Set(['insufficient_quota', 'credit_balance_exhausted', 'billing_not_active', 'enforced_spend_limit_reached', 'billing_error']);
const BILLING_CODE_PATTERN = /_(spend|usage)_limit_exceeded$/;
const CONTEXT_CODES = new Set(['context_length_exceeded', 'string_above_max_length', 'request_too_large']);
const CONTEXT_MESSAGE =
  /context length|context window|maximum context|prompt is too long|too many tokens|exceeds the maximum number of tokens|input is too long|reduce the length of the messages/i;

/** The parts of a provider error body the classifier reads (OpenAI, Anthropic and Gemini shapes). */
export interface ErrorFields {
  codes: string[];
  message: string;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function errorFields(body: unknown): ErrorFields {
  const codes: string[] = [];
  let message = '';
  if (body !== null && typeof body === 'object') {
    const top = body as Record<string, unknown>;
    const err = (top.error !== null && typeof top.error === 'object' ? top.error : top) as Record<string, unknown>;
    for (const v of [err.code, err.type, err.status]) {
      const s = typeof v === 'number' ? String(v) : str(v);
      if (s) codes.push(s);
    }
    const details = err.details;
    if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
      const c = str((details as Record<string, unknown>).error_code);
      if (c) codes.push(c);
    }
    message = str(err.message) ?? (typeof top.error === 'string' ? top.error : '');
  } else if (typeof body === 'string') {
    message = body;
  }
  return { codes, message };
}

function headerDelayMs(headers: Headers, now: number): number | null {
  const ms = headers.get('retry-after-ms');
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.ceil(Number(ms));
  const ra = headers.get('retry-after');
  if (ra === null) return null;
  if (/^\d+(\.\d+)?$/.test(ra.trim())) return Math.ceil(Number(ra) * 1000);
  const at = Date.parse(ra);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export interface ClassifyInput {
  status: number;
  headers: Headers;
  body: unknown;
  secret: string | null;
  host: string;
  now: number;
}

/**
 * Generic mapping of a non-2xx answer to a ProviderError. Adapters run their
 * own rules first (Gemini reasons, Anthropic specifics) and fall back to this.
 */
export function classifyHttpError(input: ClassifyInput): ProviderError {
  const { status, headers, body, secret, host } = input;
  const { codes, message } = errorFields(body);
  const retryAfterMs = headerDelayMs(headers, input.now);
  const shown = providerMessage(message, secret);
  const withMessage = (base: string): string => (shown ? `${base}: ${shown}` : base);
  const isBilling = codes.some((c) => BILLING_CODES.has(c) || BILLING_CODE_PATTERN.test(c));
  const isContext = status === 413 || codes.some((c) => CONTEXT_CODES.has(c)) || ((status === 400 || status === 422) && CONTEXT_MESSAGE.test(message));

  if (status === 401) return new AuthError(401, AUTH_TEXT_401);
  if (status === 403) return new AuthError(403, AUTH_TEXT_403);
  if (status === 402) return new QuotaError(BILLING_TEXT_402, { retryAfterMs: null, retryable: false });
  if (isBilling) return new QuotaError(BILLING_TEXT, { retryAfterMs: null, retryable: false });
  if (status === 429) return new QuotaError(withMessage(RATE_TEXT), { retryAfterMs, retryable: true });
  if (isContext) return new RequestError(status, CONTEXT_TEXT, 'context');
  if (status === 408 || status === 425 || status >= 500) {
    return new TransientError(withMessage(`${host} answered HTTP ${status}`), retryAfterMs, 'server');
  }
  return new RequestError(status, withMessage(`${host} answered HTTP ${status}`));
}

// ---- Transport -------------------------------------------------------------

export const DEFAULT_TIMEOUT_MS = 300_000;
export const MAX_TIMEOUT_MS = 900_000;
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_RETRIES = 4;
export const MAX_WAIT_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_CAP_MS = 60_000;

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  /** Adapter headers incl. the auth header; never logged. */
  headers: Record<string, string>;
  /** JSON body (POST). */
  body?: unknown;
  /** The key in this request, for scrubbing error texts; null for keyless local servers. */
  secret: string | null;
  /** For the request log only. */
  model: string;
  /** Per-request timeout; default 300 s, at most 900 s. */
  timeoutMs?: number;
  /** The job's signal: cancels the request and any retry wait. */
  signal: AbortSignal;
  /**
   * Adapter-specific error rules, tried before `classifyHttpError`;
   * return null to use the generic mapping.
   */
  classify?: (input: ClassifyInput) => ProviderError | null;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  /** Parsed JSON body. */
  json: unknown;
}

export interface HttpLogEntry {
  host: string;
  model: string;
  status: number | null;
  durationMs: number;
  attempt: number;
  outcome: 'ok' | 'retry' | 'error';
  errorKind?: string;
  /** The provider's request id (`request-id` / `x-request-id`), for support; holds no secret (§3.4d). */
  requestId?: string;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A provider request id from the answer headers, only when it looks like one. */
export function requestIdOf(headers: Headers): string | null {
  const v = (headers.get('request-id') ?? headers.get('x-request-id'))?.trim() ?? '';
  return REQUEST_ID.test(v) ? v : null;
}

/** Retry waiting shared by all requests of one AI round (cap 5 min, §3.2). */
export interface RetryBudget {
  waitedMs: number;
}

export interface HttpClientOptions {
  fetch: FetchLike;
  /** e.g. `QA-Workbench/0.1.0`; replaces Chromium's user-agent (S-U1). */
  userAgent: string;
  log?: (entry: HttpLogEntry) => void;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

class BodyTooLarge extends Error {}

async function readCapped(res: Response, cap: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined);
    throw new BodyTooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Maps a fetch rejection (not caused by our signals) to a fixed text; the raw message is never shown (G3 M3). */
export function networkError(e: unknown, origin: string): ProviderError {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; depth < 4 && cur instanceof Error; depth++) {
    parts.push(cur.message);
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string') parts.push(code);
    cur = (cur as { cause?: unknown }).cause;
  }
  const all = parts.join(' ');
  if (/redirect/i.test(all)) return new RequestError(0, REDIRECT_TEXT);
  const code = /net::ERR_[A-Z_]+/.exec(all)?.[0] ?? /\b(E[A-Z]{3,}|UND_ERR_[A-Z_]+)\b/.exec(all)?.[0] ?? 'network error';
  return new TransientError(`Could not reach ${origin} (${code}).`, null, 'network');
}

/** Errors the provider marked `x-should-retry: false`: never retried, even when their kind usually is. */
const NO_RETRY = new WeakSet<Error>();

function jitter(ms: number, random: () => number): number {
  return Math.round(ms * (0.8 + 0.4 * random()));
}

export class HttpClient {
  private readonly opts: Required<Omit<HttpClientOptions, 'log'>> & { log: (e: HttpLogEntry) => void };

  constructor(opts: HttpClientOptions) {
    this.opts = {
      fetch: opts.fetch,
      userAgent: opts.userAgent,
      log: opts.log ?? (() => undefined),
      now: opts.now ?? Date.now,
      random: opts.random ?? Math.random,
      sleep: opts.sleep ?? defaultSleep,
    };
  }

  /** One attempt: no retries. Throws ProviderError, or an AbortError when the job's signal fired. */
  async send(req: HttpRequest, attempt = 1): Promise<HttpResponse> {
    const { now, log } = this.opts;
    const url = new URL(req.url);
    const host = url.host;
    const timeoutMs = Math.min(req.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signal = AbortSignal.any([req.signal, timeout.signal]);
    const started = now();
    let requestId: string | null = null;
    const entry = (status: number | null, outcome: HttpLogEntry['outcome'], errorKind?: string): HttpLogEntry => ({
      host,
      model: req.model,
      status,
      durationMs: now() - started,
      attempt,
      outcome,
      ...(errorKind ? { errorKind } : {}),
      ...(requestId ? { requestId } : {}),
    });
    // Lower-case names so an adapter's `User-Agent` cannot sit beside ours.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
    headers['user-agent'] = this.opts.userAgent;
    headers.accept = 'application/json';
    if (req.body !== undefined) headers['content-type'] = 'application/json';
    try {
      let res: Response;
      try {
        res = await this.opts.fetch(url.toString(), {
          method: req.method,
          headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal,
        });
      } catch (e) {
        if (req.signal.aborted) throw abortError();
        const err = timeout.signal.aborted
          ? new TransientError(`${host} did not answer within ${Math.round(timeoutMs / 1000)} s.`, null, 'timeout')
          : networkError(e, url.origin);
        log(entry(null, 'error', err.kind));
        throw err;
      }
      requestId = requestIdOf(res.headers);
      let text: string;
      try {
        text = await readCapped(res, MAX_BODY_BYTES);
      } catch (e) {
        if (req.signal.aborted) throw abortError();
        const err =
          e instanceof BodyTooLarge
            ? new RequestError(res.status, `${host} sent an answer larger than 16 MB.`)
            : timeout.signal.aborted
              ? new TransientError(`${host} did not answer within ${Math.round(timeoutMs / 1000)} s.`, null, 'timeout')
              : networkError(e, url.origin);
        log(entry(res.status, 'error', err.kind));
        throw err;
      }
      let json: unknown = null;
      let parsed = false;
      try {
        json = JSON.parse(text) as unknown;
        parsed = true;
      } catch {
        json = text;
      }
      if (res.status < 200 || res.status >= 300) {
        const input: ClassifyInput = { status: res.status, headers: res.headers, body: json, secret: req.secret, host, now: now() };
        const err = req.classify?.(input) ?? classifyHttpError(input);
        if (res.headers.get('x-should-retry')?.trim().toLowerCase() === 'false') NO_RETRY.add(err);
        log(entry(res.status, 'error', err.kind));
        throw err;
      }
      if (!parsed) {
        const err = new TransientError(`${host} sent an answer that is not JSON.`, null, 'unreadable');
        log(entry(res.status, 'error', err.kind));
        throw err;
      }
      log(entry(res.status, 'ok'));
      return { status: res.status, headers: res.headers, json };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends with the retry policy of §3.2: TransientError and retryable
   * QuotaError up to 4 retries; a timeout or an unreadable answer once;
   * `x-should-retry: false` honoured; delay from retry-after-ms / Retry-After,
   * else 2 s · 2^n ±20 %, cap 60 s. When the next delay would pass the round's
   * 5-minute waiting cap, the job is parked: QuotaError with `resetsAt`.
   */
  async request(req: HttpRequest, budget: RetryBudget = { waitedMs: 0 }): Promise<HttpResponse> {
    let timeouts = 0;
    let unreadable = 0;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.send(req, attempt);
      } catch (e) {
        if (!(e instanceof TransientError || (e instanceof QuotaError && e.retryable))) throw e;
        if (e instanceof TransientError && e.reason === 'timeout' && ++timeouts > 1) throw e;
        if (e instanceof TransientError && e.reason === 'unreadable' && ++unreadable > 1) {
          throw new RequestError(0, e.message);
        }
        if (attempt > MAX_RETRIES) throw e;
        if (NO_RETRY.has(e)) throw e;
        const delay = e.retryAfterMs ?? Math.min(jitter(BACKOFF_BASE_MS * 2 ** (attempt - 1), this.opts.random), BACKOFF_CAP_MS);
        if (budget.waitedMs + delay > MAX_WAIT_MS) {
          const minutes = Math.max(1, Math.ceil(delay / 60_000));
          throw new QuotaError(`${e.message} The provider asked to wait about ${minutes} min; the job is paused until then.`, {
            retryAfterMs: delay,
            retryable: false,
            resetsAt: this.opts.now() + delay,
          });
        }
        this.opts.log({ host: new URL(req.url).host, model: req.model, status: null, durationMs: 0, attempt, outcome: 'retry', errorKind: e.kind });
        budget.waitedMs += delay;
        await this.opts.sleep(delay, req.signal);
      }
    }
  }
}
