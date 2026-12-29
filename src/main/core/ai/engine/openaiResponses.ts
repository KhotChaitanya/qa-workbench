// OpenAI Responses adapter (design §3.4c).
//
// `POST <baseUrl>/responses`, non-streaming and stateless: `store: false`,
// no `previous_response_id`; each turn's output items are kept as `raw` and
// sent back whole and unchanged, in order (encrypted reasoning, ids and
// `phase` included). Shape from the primary docs read in S-U4 (29 Dec 2026);
// no request has been sent (no OpenAI key), so the fixtures are hand-written.
// One adapter instance serves one job.

import { HttpClient, checkBaseUrl, errorFields, providerMessage, type ClassifyInput, type RetryBudget } from './http';
import { MODEL_NOT_FOUND_TEXT, type ReasoningEffort } from './openaiChat';
import {
  RequestError,
  type AssistantMsg,
  type CompleteRequest,
  type CompleteResult,
  type Msg,
  type ProviderAdapter,
  type ProviderError,
  type StopKind,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from './types';

export interface ResponsesPreset {
  id: string;
  label: string;
  /** Default base URL; empty when the QA must fill it in (Custom). */
  baseUrl: string;
  authHeader: 'bearer' | 'none';
  /** Send `store: false` and `include: ["reasoning.encrypted_content"]` (not in Ollama's supported fields, S-U4). */
  statelessFields: boolean;
  contextTokens: number;
  help: string;
}

/** Presets (design §3.4c, S-U4). LM Studio and vLLM are not presets: function calling over /responses is not documented there. */
export const RESPONSES_PRESETS: readonly ResponsesPreset[] = [
  {
    id: 'openai-responses',
    label: 'OpenAI (Responses)',
    baseUrl: 'https://api.openai.com/v1',
    authHeader: 'bearer',
    statelessFields: true,
    contextTokens: 128_000,
    help: 'For OpenAI models that call tools only through the Responses API. Nothing is stored at OpenAI (store: false).',
  },
  {
    id: 'openrouter-responses',
    label: 'OpenRouter (Responses)',
    baseUrl: 'https://openrouter.ai/api/v1',
    authHeader: 'bearer',
    statelessFields: true,
    contextTokens: 128_000,
    help: 'Data is passed on to the provider of the model you choose.',
  },
  {
    id: 'ollama-responses',
    label: 'Ollama (Responses, this computer)',
    baseUrl: 'http://localhost:11434/v1',
    authHeader: 'none',
    statelessFields: false,
    contextTokens: 32_768,
    help: "Raise the model's context (num_ctx) in Ollama to at least this profile's context setting.",
  },
  {
    id: 'custom-responses',
    label: 'Custom (Responses API)',
    baseUrl: '',
    authHeader: 'bearer',
    statelessFields: true,
    contextTokens: 32_768,
    help: 'Any server that implements POST /responses with function calls, statelessly.',
  },
];

export function responsesPreset(id: string): ResponsesPreset {
  const p = RESPONSES_PRESETS.find((x) => x.id === id);
  if (!p) throw new RequestError(0, `Unknown provider preset "${id}".`);
  return p;
}

export interface OpenAiResponsesConfig {
  http: HttpClient;
  baseUrl: string;
  /** null for keyless local servers. */
  key: string | null;
  authHeader: 'bearer' | 'none';
  statelessFields: boolean;
  /** null = provider default (not sent). */
  reasoningEffort: ReasoningEffort;
  timeoutMs?: number;
  budget?: RetryBudget;
}

export const ENCRYPTED_CONTENT_TEXT = 'The provider rejected a replayed reasoning item. This is a bug in QA Workbench.';
/** The API's floor for `max_output_tokens` (S-U4). */
export const MIN_OUTPUT_TOKENS = 16;

/** Item types sent back; whole items, never single fields (S-U4: "keep every output item … unchanged"). */
const REPLAY_TYPES = new Set(['message', 'function_call', 'reasoning']);
export const GENERATED_CALL_PREFIX = 'qawb-call-';

/** Responses rules before the generic mapping of §3.2 (which covers the 429 billing codes, context, 503, x-should-retry). */
export function classifyResponsesError(input: ClassifyInput): ProviderError | null {
  const { codes, message } = errorFields(input.body);
  if (codes.includes('invalid_encrypted_content')) return new RequestError(input.status, ENCRYPTED_CONTENT_TEXT);
  if (input.status === 404 && (codes.includes('model_not_found') || /model/i.test(message))) return new RequestError(404, MODEL_NOT_FOUND_TEXT);
  return null;
}

// ---- Wire shapes -----------------------------------------------------------

type Item = Record<string, unknown>;

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** The turn's output items as sent back: stored items of the allowed types, whole; a turn without stored items is rebuilt. */
export function replayItems(msg: AssistantMsg): Item[] {
  const raw = isObject(msg.raw) && Array.isArray(msg.raw.output) ? (msg.raw.output as unknown[]).filter(isObject) : null;
  if (raw) return raw.filter((i) => typeof i.type === 'string' && REPLAY_TYPES.has(i.type));
  const items: Item[] = [];
  if (msg.text) items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: msg.text }] });
  for (const c of msg.calls) {
    items.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: c.argsError === undefined ? JSON.stringify(c.args ?? {}) : '{}' });
  }
  return items;
}

/** Neutral history → input items. Results are `function_call_output` items by call id; a nudge follows as a user message. */
export function wireInput(messages: Msg[]): Item[] {
  const out: Item[] = [];
  for (const m of messages) {
    if (m.role === 'user') out.push({ type: 'message', role: 'user', content: m.text });
    else if (m.role === 'assistant') out.push(...replayItems(m));
    else {
      for (const r of m.results) {
        // No error flag exists on function_call_output: the text says it (as in the Chat adapter).
        out.push({ type: 'function_call_output', call_id: r.callId, output: r.isError && !/^error\b/i.test(r.text) ? `Error: ${r.text}` : r.text });
      }
    }
  }
  return out;
}

function wireTools(tools: ToolSpec[]): unknown[] {
  // strict: false sent explicitly: omitted, the API applies strict mode when the schema allows it (S-U4).
  return tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false }));
}

/**
 * Usage: `input_tokens` is the whole prompt; cached and cache-written tokens
 * are parts of it [inferred for cache_write_tokens], so `input` is the rest
 * and the three add up to `input_tokens` (types.ts contract).
 */
export function readResponsesUsage(body: Record<string, unknown>, requestChars: number, outputChars: number): { usage: Usage; estimated: boolean } {
  const u = isObject(body.usage) ? body.usage : null;
  if (!u || typeof u.input_tokens !== 'number' || typeof u.output_tokens !== 'number') {
    return { usage: { input: Math.ceil(requestChars / 4), cachedInput: 0, cacheWrite: 0, output: Math.ceil(outputChars / 4) }, estimated: true };
  }
  const total = num(u.input_tokens);
  const d = isObject(u.input_tokens_details) ? u.input_tokens_details : {};
  const cached = Math.min(total, num(d.cached_tokens));
  const written = Math.min(total - cached, num(d.cache_write_tokens));
  return { usage: { input: total - cached - written, cachedInput: cached, cacheWrite: written, output: num(u.output_tokens) }, estimated: false };
}

// ---- Adapter ---------------------------------------------------------------

export class OpenAiResponsesAdapter implements ProviderAdapter {
  private readonly cfg: OpenAiResponsesConfig;
  private readonly url: string;
  private readonly budget: RetryBudget;
  private generated = 0;

  constructor(cfg: OpenAiResponsesConfig) {
    this.cfg = cfg;
    this.url = `${checkBaseUrl(cfg.baseUrl)}/responses`;
    this.budget = cfg.budget ?? { waitedMs: 0 };
  }

  headers(): Record<string, string> {
    return this.cfg.key && this.cfg.authHeader === 'bearer' ? { authorization: `Bearer ${this.cfg.key}` } : {};
  }

  /** Never sent: previous_response_id, tool_choice, parallel_tool_calls (§3.4c). */
  buildBody(req: Omit<CompleteRequest, 'signal'>): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      // Instructions are not carried over between responses: sent every time.
      instructions: req.system,
      input: wireInput(req.messages),
      max_output_tokens: Math.max(MIN_OUTPUT_TOKENS, req.maxOutputTokens),
    };
    if (req.tools.length > 0) body.tools = wireTools(req.tools);
    if (this.cfg.reasoningEffort) body.reasoning = { effort: this.cfg.reasoningEffort };
    if (this.cfg.statelessFields) {
      body.store = false;
      body.include = ['reasoning.encrypted_content'];
    }
    return body;
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const body = this.buildBody(req);
    const res = await this.cfg.http.request(
      {
        method: 'POST',
        url: this.url,
        headers: this.headers(),
        body,
        secret: this.cfg.key,
        model: req.model,
        signal: req.signal,
        classify: classifyResponsesError,
        ...(this.cfg.timeoutMs ? { timeoutMs: this.cfg.timeoutMs } : {}),
      },
      this.budget,
    );
    return this.parse(res.json, req.model, JSON.stringify(body).length);
  }

  parse(json: unknown, requestedModel: string, requestChars: number): CompleteResult {
    if (!isObject(json)) throw new RequestError(0, 'The provider sent an answer in an unexpected shape.');
    const status = typeof json.status === 'string' ? json.status : 'completed';
    if (isObject(json.error) || status === 'failed') {
      const shown = providerMessage(errorFields(json).message, this.cfg.key);
      throw new RequestError(0, `The provider reported a failed response${shown ? `: ${shown}` : '.'}`);
    }
    if (status === 'cancelled') throw new RequestError(0, 'The provider cancelled the response.');
    if (status !== 'completed' && status !== 'incomplete') throw new RequestError(0, `The provider answered with the status "${status.slice(0, 40)}".`);

    const items = Array.isArray(json.output) ? (json.output as unknown[]).filter(isObject) : [];
    const texts: string[] = [];
    const calls: ToolCall[] = [];
    let refused = false;
    let outChars = 0;
    const stored: Item[] = items.map((item) => {
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content as unknown[]) {
          if (!isObject(part)) continue;
          if (part.type === 'output_text' && typeof part.text === 'string') {
            texts.push(part.text);
            outChars += part.text.length;
          } else if (part.type === 'refusal') refused = true;
        }
        return item;
      }
      if (item.type !== 'function_call') return item;
      const name = typeof item.name === 'string' ? item.name : '';
      const argText = typeof item.arguments === 'string' ? item.arguments : '';
      outChars += argText.length;
      // A compatible server that omits call_id gets one; the stored item carries it so the output matches (only that field).
      const hasId = typeof item.call_id === 'string' && item.call_id.length > 0;
      const id = hasId ? (item.call_id as string) : `${GENERATED_CALL_PREFIX}${++this.generated}`;
      const call: ToolCall = { id, name, args: undefined };
      try {
        call.args = argText.trim() === '' ? {} : (JSON.parse(argText) as unknown);
        if (!isObject(call.args)) call.argsError = 'the arguments are not a JSON object';
      } catch (e) {
        call.argsError = `arguments are not valid JSON (${e instanceof Error ? e.message.slice(0, 80) : 'parse error'})`;
      }
      if (name === '') call.argsError = 'the call has no tool name';
      calls.push(call);
      return hasId ? item : { ...item, call_id: id };
    });
    const message: AssistantMsg = { role: 'assistant', text: texts.join(''), calls, raw: { output: stored } };

    let stop: StopKind;
    if (refused) stop = 'filtered';
    else if (status === 'incomplete') {
      const details = isObject(json.incomplete_details) ? json.incomplete_details : {};
      const reason = typeof details.reason === 'string' ? details.reason : '';
      if (reason === 'max_output_tokens') stop = 'length';
      else if (reason === 'content_filter') stop = 'filtered';
      else throw new RequestError(0, `The response stopped early ("${reason.slice(0, 40) || 'no reason'}").`);
    } else stop = calls.length === 0 ? 'end' : calls.some((c) => c.argsError !== undefined) ? 'malformed' : 'tools';

    const { usage, estimated } = readResponsesUsage(json, requestChars, outChars);
    const answered = typeof json.model === 'string' && json.model.length > 0 ? json.model : requestedModel;
    return { message, usage, usageEstimated: estimated, answeredBy: { model: answered, fallbackFrom: null }, stop };
  }
}
