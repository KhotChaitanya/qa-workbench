// Neutral conversation model shared by the agent engine and every provider
// adapter (design §3.1). Adapters translate to and from their wire format;
// the engine only ever sees these shapes.

import type { JsonSchemaSubset } from './toolSchema';

export type { JsonSchemaSubset } from './toolSchema';

export interface ToolSpec {
  name: string;
  description: string;
  /** Portable parameter schema (§3.1 subset); checked with `checkToolSpec`. */
  parameters: JsonSchemaSubset;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed JSON arguments; validated by the engine before the tool runs. */
  args: unknown;
  /** Set when the provider sent arguments that are not valid JSON; the call never runs. */
  argsError?: string;
}

export interface ToolResult {
  callId: string;
  name: string;
  text: string;
  isError: boolean;
}

export interface UserMsg {
  role: 'user';
  text: string;
}

export interface AssistantMsg {
  role: 'assistant';
  text: string;
  calls: ToolCall[];
  /** The provider's own turn, replayed through the adapter's allowlist; never inspected by the engine. */
  raw: unknown;
}

export interface ToolMsg {
  role: 'tool';
  results: ToolResult[];
}

export type Msg = UserMsg | AssistantMsg | ToolMsg;

/** Token counts of one request. `input` excludes cached and cache-written tokens (G3r M5). */
export interface Usage {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

/** Which model produced the turn; `fallbackFrom` names the profile's model when a provider fallback answered (D-6). */
export interface AnsweredBy {
  model: string;
  fallbackFrom: string | null;
}

export type StopKind = 'tools' | 'end' | 'length' | 'filtered' | 'malformed';

export interface CompleteRequest {
  model: string;
  system: string;
  messages: Msg[];
  tools: ToolSpec[];
  maxOutputTokens: number;
  signal: AbortSignal;
  /**
   * Index in `messages` of the first message changed since the previous
   * request (batch elision, §3.3), or null when the history only grew.
   * Adapters with history-bound reasoning (Anthropic) use it.
   */
  firstChangedIndex: number | null;
}

export interface CompleteResult {
  message: AssistantMsg;
  usage: Usage;
  answeredBy: AnsweredBy;
  stop: StopKind;
  /** True when the provider sent no usage and the adapter estimated it (chars / 4). */
  usageEstimated: boolean;
}

/** A model's own limits as the provider reports them; null when it does not say (Test connection, UA-11). */
export interface ModelInfo {
  /** The provider's id for the model (an alias resolves to it). */
  id: string;
  maxInputTokens: number | null;
  maxOutputTokens: number | null;
}

export interface ProviderAdapter {
  complete(req: CompleteRequest): Promise<CompleteResult>;
  /** Only where the provider has a model lookup worth asking (Anthropic `GET /v1/models/<id>`). */
  modelInfo?(model: string, signal: AbortSignal): Promise<ModelInfo>;
}

/** Full prompt size of a request: what counts against the context window and the budget (§3.3, G3r M5). */
export function promptTokens(u: Usage): number {
  return u.input + u.cachedInput + u.cacheWrite;
}

export function emptyUsage(): Usage {
  return { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    cachedInput: a.cachedInput + b.cachedInput,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
  };
}

// ---- Errors (§3.2). Messages never contain the key: adapters build them from
// fixed texts or scrubbed provider messages.

export abstract class ProviderError extends Error {
  abstract readonly kind: 'auth' | 'quota' | 'transient' | 'request';
}

/** 401/403 or a key the provider rejects. Not retried; refreshes the status. */
export class AuthError extends ProviderError {
  readonly kind = 'auth';
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

/**
 * Rate limit (retryable) or billing / spend cap (not retryable). `resetsAt`
 * (epoch ms) is set when the job is parked because the provider asked to
 * wait longer than the retry cap allows (§3.2).
 */
export class QuotaError extends ProviderError {
  readonly kind = 'quota';
  readonly retryAfterMs: number | null;
  readonly retryable: boolean;
  readonly resetsAt: number | null;
  constructor(message: string, opts: { retryAfterMs: number | null; retryable: boolean; resetsAt?: number | null }) {
    super(message);
    this.name = 'QuotaError';
    this.retryAfterMs = opts.retryAfterMs;
    this.retryable = opts.retryable;
    this.resetsAt = opts.resetsAt ?? null;
  }
}

/**
 * Server error, overload, timeout or network failure; retried by the
 * HttpClient policy. `cause` tells the policy how often it may retry:
 * a timed-out request (possibly processed and billed) and an unreadable
 * answer are retried once only.
 */
export class TransientError extends ProviderError {
  readonly kind = 'transient';
  readonly retryAfterMs: number | null;
  readonly reason: 'server' | 'timeout' | 'network' | 'unreadable';
  constructor(message: string, retryAfterMs: number | null = null, reason: 'server' | 'timeout' | 'network' | 'unreadable' = 'server') {
    super(message);
    this.name = 'TransientError';
    this.retryAfterMs = retryAfterMs;
    this.reason = reason;
  }
}

/**
 * Bad request, unknown model, or a bug of ours; never retried.
 * `reason: 'context'` marks a prompt that does not fit the model.
 */
export class RequestError extends ProviderError {
  readonly kind = 'request';
  readonly status: number;
  readonly reason: 'context' | 'other';
  constructor(status: number, message: string, reason: 'context' | 'other' = 'other') {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.reason = reason;
  }
}
