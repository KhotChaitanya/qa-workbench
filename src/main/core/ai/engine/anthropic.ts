// Native Anthropic Messages adapter (design §3.4d).
//
// `POST <base>/v1/messages`, non-streaming, `x-api-key` + a pinned
// `anthropic-version`. Facts: Anthropic API reference cached 2026-11-03 (§7 g)
// and the live docs read in S-U5 (29 Dec 2026). No request has been sent: no
// Anthropic API key exists (D-7), so the fixtures are hand-written from the docs
// and the profile kind stays "untested" until a recorded exchange exists.
//
// One adapter instance per job: it remembers how far back thinking blocks had
// to be stripped after a signature 400, so later requests of the same job do
// not fail the same way again.

import { HttpClient, checkBaseUrl, checkPathModelId, errorFields, providerMessage, CONTEXT_TEXT, type ClassifyInput, type RetryBudget } from './http';
import type { ReasoningEffort } from './openaiChat';
import {
  RequestError,
  TransientError,
  type AssistantMsg,
  type CompleteRequest,
  type CompleteResult,
  type ModelInfo,
  type Msg,
  type ProviderAdapter,
  type ProviderError,
  type StopKind,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from './types';

/** Pinned API version; changing it is a code change with its own fixtures. */
export const ANTHROPIC_VERSION = '2026-10-21';
/** Server-side refusal fallback (D-6); Claude API only, so the Anthropic preset only. */
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export const ANTHROPIC_PRESET = {
  id: 'anthropic',
  label: 'Anthropic (Claude API)',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-5-6',
  models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'],
  /** The models take 1M tokens; 200k keeps inline inputs ≤ 80k and the cost of one job down (G3r M5). */
  contextTokens: 200_000,
  maxOutputTokens: 32_768,
  requestTimeoutS: 600,
  help: 'Create an API key in the Claude Console. Usage is billed to that Console organization.',
} as const;

export type AnthropicPresetId = 'anthropic' | 'custom';

export interface AnthropicConfig {
  http: HttpClient;
  /** `anthropic` sends the refusal fallback; `custom` (a gateway) never does (G3r m2). */
  preset: AnthropicPresetId;
  baseUrl: string;
  key: string;
  reasoningEffort: ReasoningEffort;
  timeoutMs?: number;
  budget?: RetryBudget;
}

export const ANTHROPIC_MODEL_TEXT = 'The model was not found or is not available to this key.';
export const BINDING_TEXT =
  'Anthropic rejected a replayed thinking block because the conversation history changed. This is a bug in QA Workbench.';
/** Error result for a call in a turn that did not end with tool_use (§3.4d): it never runs. */
export const NOT_RUN_TEXT = 'the turn did not end with a tool call, so this call was not run; call the tool again';

/** The 400 for a thinking block bound to another history; no error code exists, the docs say to match the text (S-U5 b). */
const BINDING_MESSAGE = /bound to a different conversation/i;

/** Content block types sent back; the allowlist is the single place that decides (G3r M3, S-U5 g). */
const REPLAY_TYPES = new Set(['text', 'tool_use', 'thinking', 'redacted_thinking', 'fallback']);
const THINKING_TYPES = new Set(['thinking', 'redacted_thinking']);

/** A thinking-signature 400; `wireIndex` is the message the provider named, when it named one. */
export class ThinkingBindingError extends RequestError {
  readonly wireIndex: number | null;
  constructor(wireIndex: number | null) {
    super(400, BINDING_TEXT);
    this.name = 'ThinkingBindingError';
    this.wireIndex = wireIndex;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * Anthropic rules tried before the generic mapping of §3.2, which already
 * covers 401/403, 402 `billing_error`, `enforced_spend_limit_reached`, 429
 * with `retry-after`, "prompt is too long", 413, 409 and 500/504/529.
 */
export function classifyAnthropicError(input: ClassifyInput): ProviderError | null {
  const { message } = errorFields(input.body);
  if (input.status === 400 && BINDING_MESSAGE.test(message)) {
    // Message format `messages.<n>.content.<m>: …` [inferred]; without it the whole history is stripped.
    const m = /\bmessages\.(\d+)\b/.exec(message);
    return new ThinkingBindingError(m ? Number(m[1]) : null);
  }
  if (input.status === 404) return new RequestError(404, ANTHROPIC_MODEL_TEXT);
  return null;
}

// ---- Wire shapes -----------------------------------------------------------

type Block = Record<string, unknown>;
interface WireMessage {
  role: 'user' | 'assistant';
  content: Block[];
}

export interface WireHistory {
  messages: WireMessage[];
  /** Wire index of each neutral message (tool results and a nudge share one user message). */
  wireOf: number[];
}

/** Only the final assistant message may be empty [inferred]; ours never is the final one. */
function nonEmpty(blocks: Block[]): Block[] {
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '(no answer)' }];
}

/** The assistant turn as sent back: stored blocks verbatim (allowlisted types); a turn without stored blocks is rebuilt. */
export function replayAssistant(msg: AssistantMsg): Block[] {
  const raw = isObject(msg.raw) && Array.isArray(msg.raw.content) ? (msg.raw.content as unknown[]).filter(isObject) : null;
  let blocks: Block[];
  if (raw) {
    blocks = raw.filter((b) => typeof b.type === 'string' && REPLAY_TYPES.has(b.type));
  } else {
    blocks = [];
    if (msg.text) blocks.push({ type: 'text', text: msg.text });
    for (const c of msg.calls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: isObject(c.args) ? c.args : {} });
  }
  return nonEmpty(blocks);
}

/**
 * Neutral history → Anthropic messages. Roles alternate: tool results and an
 * engine nudge after them form one user message, results first (S-U5).
 */
export function wireMessages(messages: Msg[]): WireHistory {
  const out: WireMessage[] = [];
  const wireOf: number[] = [];
  const pushUser = (blocks: Block[]): void => {
    const last = out[out.length - 1];
    if (last && last.role === 'user') {
      last.content.push(...blocks);
      // tool_result blocks must come first in the content array.
      last.content = [...last.content.filter((b) => b.type === 'tool_result'), ...last.content.filter((b) => b.type !== 'tool_result')];
    } else out.push({ role: 'user', content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'user') pushUser([{ type: 'text', text: m.text }]);
    else if (m.role === 'assistant') out.push({ role: 'assistant', content: replayAssistant(m) });
    else {
      pushUser(m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.callId, content: r.text, ...(r.isError ? { is_error: true } : {}) })));
    }
    wireOf.push(out.length - 1);
  }
  return { messages: out, wireOf };
}

/**
 * Drops every thinking block of the assistant turns from wire index `from` on,
 * the newest included: the docs allow leaving out a suffix of the thinking
 * blocks, never one in between (S-U5 c/e). Text and tool_use blocks stay.
 */
export function stripThinkingFrom(history: WireHistory, from: number): WireHistory {
  return {
    wireOf: history.wireOf,
    messages: history.messages.map((m, i) =>
      i >= from && m.role === 'assistant' ? { role: m.role, content: nonEmpty(m.content.filter((b) => !THINKING_TYPES.has(b.type as string))) } : m,
    ),
  };
}

function wireTools(tools: ToolSpec[]): unknown[] {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
}

/** `input_tokens` is the uncached remainder; prompt size = input + cache creation + cache read (G3r M5). */
export function readAnthropicUsage(body: Record<string, unknown>, requestChars: number, outputChars: number): { usage: Usage; estimated: boolean } {
  const u = isObject(body.usage) ? body.usage : null;
  if (!u || typeof u.input_tokens !== 'number') {
    return { usage: { input: Math.ceil(requestChars / 4), cachedInput: 0, cacheWrite: 0, output: Math.ceil(outputChars / 4) }, estimated: true };
  }
  return {
    usage: { input: num(u.input_tokens), cachedInput: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens), output: num(u.output_tokens) },
    estimated: false,
  };
}

// ---- Adapter ---------------------------------------------------------------

export class AnthropicAdapter implements ProviderAdapter {
  private readonly cfg: AnthropicConfig;
  private readonly base: string;
  private readonly budget: RetryBudget;
  /** Neutral index from which thinking stays stripped after a signature 400 (this job only). */
  private stripFloor = Number.POSITIVE_INFINITY;
  private generated = 0;

  constructor(cfg: AnthropicConfig) {
    this.cfg = cfg;
    this.base = checkBaseUrl(cfg.baseUrl);
    this.budget = cfg.budget ?? { waitedMs: 0 };
  }

  url(): string {
    return `${this.base}/v1/messages`;
  }

  /** The fallback is sent on every request of the job, Anthropic preset only, never for Haiku models (S-U5). */
  usesFallback(model: string): boolean {
    return this.cfg.preset === 'anthropic' && !/^claude-haiku-/.test(model);
  }

  headers(model: string): Record<string, string> {
    return {
      'x-api-key': this.cfg.key,
      'anthropic-version': ANTHROPIC_VERSION,
      ...(this.usesFallback(model) ? { 'anthropic-beta': FALLBACK_BETA } : {}),
    };
  }

  /** Neutral index from which thinking blocks are dropped: the engine's changed index or an earlier floor. */
  private stripFromNeutral(req: Pick<CompleteRequest, 'firstChangedIndex'>): number {
    return Math.min(req.firstChangedIndex ?? Number.POSITIVE_INFINITY, this.stripFloor);
  }

  buildBody(req: Omit<CompleteRequest, 'signal'>, stripFromNeutral: number = this.stripFromNeutral(req)): { body: Record<string, unknown>; history: WireHistory } {
    // Assistant turns from the first changed message's wire index on lose their thinking blocks.
    const full = wireMessages(req.messages);
    const from = full.wireOf[Math.max(0, stripFromNeutral)];
    const history = from === undefined ? full : stripThinkingFrom(full, from);
    const body: Record<string, unknown> = {
      model: checkPathModelId(req.model),
      max_tokens: req.maxOutputTokens,
      system: req.system,
      messages: history.messages,
      cache_control: { type: 'ephemeral' },
    };
    if (req.tools.length > 0) body.tools = wireTools(req.tools);
    if (this.cfg.reasoningEffort) body.output_config = { effort: this.cfg.reasoningEffort };
    if (this.usesFallback(req.model)) body.fallbacks = 'default';
    return { body, history };
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    let stripNeutral = this.stripFromNeutral(req);
    for (let attempt = 1; ; attempt++) {
      const { body, history } = this.buildBody(req, stripNeutral);
      try {
        const res = await this.cfg.http.request(
          {
            method: 'POST',
            url: this.url(),
            headers: this.headers(req.model),
            body,
            secret: this.cfg.key,
            model: req.model,
            signal: req.signal,
            classify: classifyAnthropicError,
            ...(this.cfg.timeoutMs ? { timeoutMs: this.cfg.timeoutMs } : {}),
          },
          this.budget,
        );
        return this.parse(res.json, req.model, JSON.stringify(body).length);
      } catch (e) {
        if (!(e instanceof ThinkingBindingError) || attempt > 1) throw e;
        // One retry: strip from the named message (or the whole history) and every turn after it (S-U5 b, c/e).
        const named = e.wireIndex === null ? -1 : history.wireOf.indexOf(e.wireIndex);
        if (named >= 0 && named < stripNeutral) stripNeutral = named;
        else if (stripNeutral > 0) stripNeutral = 0;
        else throw e;
        this.stripFloor = stripNeutral;
      }
    }
  }

  /**
   * `GET /v1/models/<id>` (accepts an alias): the model's id and its `max_input_tokens` / `max_tokens`,
   * both nullable (S-U5 d). Used by Test connection; no beta header (the fallback is a Messages feature).
   */
  async modelInfo(model: string, signal: AbortSignal): Promise<ModelInfo> {
    const res = await this.cfg.http.request(
      {
        method: 'GET',
        url: `${this.base}/v1/models/${checkPathModelId(model)}`,
        headers: { 'x-api-key': this.cfg.key, 'anthropic-version': ANTHROPIC_VERSION },
        secret: this.cfg.key,
        model,
        signal,
        classify: classifyAnthropicError,
        ...(this.cfg.timeoutMs ? { timeoutMs: this.cfg.timeoutMs } : {}),
      },
      this.budget,
    );
    const j = isObject(res.json) ? res.json : {};
    const limit = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);
    const id = typeof j.id === 'string' && j.id.length > 0 && j.id.length <= 200 ? j.id : model;
    return { id, maxInputTokens: limit(j.max_input_tokens), maxOutputTokens: limit(j.max_tokens) };
  }

  parse(json: unknown, requestedModel: string, requestChars: number): CompleteResult {
    if (!isObject(json)) throw new RequestError(0, 'Anthropic sent an answer in an unexpected shape.');
    if (isObject(json.error) || json.type === 'error') {
      const shown = providerMessage(errorFields(json).message, this.cfg.key);
      throw new RequestError(0, `Anthropic sent an error${shown ? `: ${shown}` : '.'}`);
    }
    const blocks = Array.isArray(json.content) ? (json.content as unknown[]).filter(isObject) : [];
    const texts: string[] = [];
    const calls: ToolCall[] = [];
    let fallbackFrom: string | null = null;
    let outChars = 0;
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string') {
        texts.push(b.text);
        outChars += b.text.length;
      } else if (b.type === 'tool_use') {
        const name = typeof b.name === 'string' ? b.name : '';
        const id = typeof b.id === 'string' && b.id.length > 0 ? b.id : `qawb-call-${++this.generated}`;
        const call: ToolCall = { id, name, args: b.input === undefined ? {} : b.input };
        if (name === '') call.argsError = 'the call has no tool name';
        else if (!isObject(call.args)) call.argsError = 'the arguments are not a JSON object';
        outChars += JSON.stringify(b.input ?? {}).length;
        calls.push(call);
      } else if (b.type === 'fallback' && isObject(b.from) && typeof b.from.model === 'string') {
        fallbackFrom = b.from.model;
      }
    }
    const answered = typeof json.model === 'string' && json.model.length > 0 ? json.model : requestedModel;
    // Verbatim: every block as received; the replay allowlist filters by type.
    const message: AssistantMsg = { role: 'assistant', text: texts.join(''), calls, raw: { content: blocks } };
    const notRun = (): void => {
      for (const c of calls) c.argsError ??= NOT_RUN_TEXT;
    };

    // Checked before the content is used (§3.4d).
    const reason = typeof json.stop_reason === 'string' ? json.stop_reason : '';
    let stop: StopKind;
    switch (reason) {
      case 'tool_use':
        stop = calls.length === 0 || calls.some((c) => c.argsError !== undefined) ? 'malformed' : 'tools';
        break;
      case 'end_turn':
      case 'stop_sequence':
        if (calls.length > 0) {
          notRun();
          stop = 'malformed';
        } else stop = 'end';
        break;
      case 'max_tokens':
        // The engine gives every call of a cut-off turn the "cut off" result; none runs (G3r M8).
        stop = 'length';
        break;
      case 'refusal':
        stop = 'filtered';
        break;
      case 'pause_turn':
      case 'schema_enforcement_failed':
        notRun();
        stop = 'malformed';
        break;
      case 'model_context_window_exceeded':
        // No error code exists for prompt-too-long; this stop reason is the signal (S-U5).
        throw new RequestError(0, CONTEXT_TEXT, 'context');
      case 'server_timeout':
        throw new TransientError('Anthropic stopped the turn on a server timeout.', null, 'server');
      default:
        throw new RequestError(0, `Anthropic ended the turn with the reason "${reason.slice(0, 40) || 'none'}".`);
    }
    const { usage, estimated } = readAnthropicUsage(json, requestChars, outChars);
    return { message, usage, usageEstimated: estimated, answeredBy: { model: answered, fallbackFrom }, stop };
  }
}
