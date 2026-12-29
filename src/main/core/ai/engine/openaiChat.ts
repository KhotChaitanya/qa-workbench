// OpenAI-compatible Chat Completions adapter (design §3.4a).
//
// `POST <baseUrl>/chat/completions`, non-streaming. Serves OpenAI and every
// server speaking the same shape (OpenRouter, Groq, DeepSeek, Mistral,
// Ollama, LM Studio, a custom gateway). One adapter instance serves one job:
// it is built from the job's profile snapshot.

import { HttpClient, checkBaseUrl, errorFields, providerMessage, type ClassifyInput, type RetryBudget } from './http';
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

export type ChatAuthHeader = 'bearer' | 'api-key' | 'none';
export type ChatTokenField = 'max_completion_tokens' | 'max_tokens';
export type ReasoningEffort = 'low' | 'medium' | 'high' | null;

export interface ChatPreset {
  id: string;
  label: string;
  /** Default base URL; empty when the QA must fill it in (Azure, Custom). */
  baseUrl: string;
  authHeader: ChatAuthHeader;
  tokenField: ChatTokenField;
  contextTokens: number;
  /** DeepSeek thinking models need `reasoning_content` sent back with tool calls. */
  replayReasoningContent: boolean;
  /** Whether `reasoning_effort` may be sent when the QA chose one. */
  reasoningEffort: boolean;
  help: string;
}

/**
 * Presets (design §3.4a). Base URLs and token fields per provider docs read
 * 28 Dec 2026 (§7 a); context defaults are conservative starting values the
 * QA may raise (§3.3).
 */
export const CHAT_PRESETS: readonly ChatPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    authHeader: 'bearer',
    tokenField: 'max_completion_tokens',
    contextTokens: 128_000,
    replayReasoningContent: false,
    reasoningEffort: true,
    help: 'Models that call tools only on the Responses API need the "OpenAI Responses" profile type.',
  },
  {
    id: 'azure-openai',
    label: 'Azure OpenAI (v1)',
    baseUrl: '',
    authHeader: 'api-key',
    tokenField: 'max_completion_tokens',
    contextTokens: 128_000,
    replayReasoningContent: false,
    reasoningEffort: true,
    help: 'Base URL https://<resource>.openai.azure.com/openai/v1 ; the model is your deployment name.',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    authHeader: 'bearer',
    tokenField: 'max_tokens',
    contextTokens: 128_000,
    replayReasoningContent: false,
    reasoningEffort: true,
    help: 'Data is passed on to the provider of the model you choose.',
  },
  {
    id: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    authHeader: 'bearer',
    tokenField: 'max_completion_tokens',
    contextTokens: 128_000,
    replayReasoningContent: false,
    reasoningEffort: false,
    help: '',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    authHeader: 'bearer',
    tokenField: 'max_tokens',
    contextTokens: 128_000,
    replayReasoningContent: true,
    reasoningEffort: false,
    help: '',
  },
  {
    id: 'mistral',
    label: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    authHeader: 'bearer',
    tokenField: 'max_tokens',
    contextTokens: 128_000,
    replayReasoningContent: false,
    reasoningEffort: false,
    help: '',
  },
  {
    id: 'ollama',
    label: 'Ollama (this computer)',
    baseUrl: 'http://localhost:11434/v1',
    authHeader: 'none',
    tokenField: 'max_tokens',
    contextTokens: 32_768,
    replayReasoningContent: false,
    reasoningEffort: false,
    help: "Raise the model's context (num_ctx) in Ollama to at least this profile's context setting; Ollama may cut longer prompts silently.",
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (this computer)',
    baseUrl: 'http://localhost:1234/v1',
    authHeader: 'none',
    tokenField: 'max_tokens',
    contextTokens: 32_768,
    replayReasoningContent: false,
    reasoningEffort: false,
    help: 'Load the model with a context length of at least this profile’s context setting.',
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    baseUrl: '',
    authHeader: 'bearer',
    tokenField: 'max_tokens',
    contextTokens: 32_768,
    replayReasoningContent: false,
    reasoningEffort: true,
    help: 'Any server that implements POST /chat/completions with tool calls.',
  },
];

export function chatPreset(id: string): ChatPreset {
  const p = CHAT_PRESETS.find((x) => x.id === id);
  if (!p) throw new RequestError(0, `Unknown provider preset "${id}".`);
  return p;
}

export interface OpenAiChatConfig {
  http: HttpClient;
  baseUrl: string;
  /** null for keyless local servers. */
  key: string | null;
  authHeader: ChatAuthHeader;
  tokenField: ChatTokenField;
  replayReasoningContent: boolean;
  /** null = provider default (not sent). */
  reasoningEffort: ReasoningEffort;
  timeoutMs?: number;
  /** Retry waiting shared by the whole AI round. */
  budget?: RetryBudget;
}

export const RESPONSES_ONLY_TEXT = 'This model calls tools only through the Responses API. Use the "OpenAI Responses" profile type for it.';
export const MODEL_NOT_FOUND_TEXT = 'The model was not found or is not available to this key.';
const RESPONSES_ONLY = /responses api|v1\/responses|only supported (in|on|with) .*responses/i;

/** Chat-specific error rules, before the generic mapping of §3.2. */
export function classifyChatError(input: ClassifyInput): ProviderError | null {
  const { codes, message } = errorFields(input.body);
  if ((input.status === 400 || input.status === 404) && RESPONSES_ONLY.test(message)) return new RequestError(input.status, RESPONSES_ONLY_TEXT);
  if (input.status === 404 && (codes.includes('model_not_found') || /model/i.test(message))) return new RequestError(404, MODEL_NOT_FOUND_TEXT);
  return null;
}

// ---- Wire shapes -----------------------------------------------------------

interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface WireAssistant {
  role: 'assistant';
  content: string | null;
  tool_calls?: WireToolCall[];
  reasoning_content?: string;
}

type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | WireAssistant
  | { role: 'tool'; tool_call_id: string; content: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function wireTools(tools: ToolSpec[]): unknown[] {
  return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

/** The replay allowlist (§3.1): only these fields of a stored assistant turn are sent back. */
export function replayAssistant(msg: AssistantMsg, replayReasoningContent: boolean): WireAssistant {
  const raw = isObject(msg.raw) ? msg.raw : null;
  const out: WireAssistant = { role: 'assistant', content: msg.text.length > 0 ? msg.text : null };
  if (raw && (typeof raw.content === 'string' || raw.content === null)) out.content = raw.content;
  const calls = msg.calls.map((c) => ({
    id: c.id,
    type: 'function' as const,
    // Invalid arguments are sent back as {} so a server that parses them does not refuse the history.
    function: { name: c.name, arguments: c.argsError === undefined ? JSON.stringify(c.args ?? {}) : '{}' },
  }));
  const rawCalls = raw && Array.isArray(raw.tool_calls) ? raw.tool_calls : null;
  if (rawCalls && rawCalls.length === calls.length) {
    // Keep the provider's own argument text when it was valid JSON (byte-exact history helps prompt caching).
    calls.forEach((c, i) => {
      const fn = isObject(rawCalls[i]) && isObject(rawCalls[i].function) ? rawCalls[i].function : null;
      if (fn && typeof fn.arguments === 'string' && msg.calls[i]?.argsError === undefined) c.function.arguments = fn.arguments;
    });
  }
  if (calls.length > 0) out.tool_calls = calls;
  if (replayReasoningContent && raw && typeof raw.reasoning_content === 'string') out.reasoning_content = raw.reasoning_content;
  return out;
}

export function wireMessages(system: string, messages: Msg[], replayReasoningContent: boolean): WireMessage[] {
  const out: WireMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant') out.push(replayAssistant(m, replayReasoningContent));
    else for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.callId, content: r.isError && !/^error\b/i.test(r.text) ? `Error: ${r.text}` : r.text });
  }
  return out;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** Usage incl. cached prompt tokens (OpenAI `prompt_tokens_details.cached_tokens`, DeepSeek `prompt_cache_hit_tokens`). */
export function readUsage(body: Record<string, unknown>, requestChars: number, outputChars: number): { usage: Usage; estimated: boolean } {
  const u = isObject(body.usage) ? body.usage : null;
  const prompt = u ? num(u.prompt_tokens) : null;
  const completion = u ? num(u.completion_tokens) : null;
  if (prompt === null || completion === null) {
    return { usage: { input: estimateTokens(requestChars), cachedInput: 0, cacheWrite: 0, output: estimateTokens(outputChars) }, estimated: true };
  }
  const details = u && isObject(u.prompt_tokens_details) ? u.prompt_tokens_details : null;
  const cached = Math.min(prompt, (details ? num(details.cached_tokens) : null) ?? (u ? num(u.prompt_cache_hit_tokens) : null) ?? 0);
  return { usage: { input: prompt - cached, cachedInput: cached, cacheWrite: 0, output: completion }, estimated: false };
}

// ---- Adapter ---------------------------------------------------------------

export class OpenAiChatAdapter implements ProviderAdapter {
  private readonly cfg: OpenAiChatConfig;
  private readonly url: string;
  private readonly budget: RetryBudget;
  private generatedIds = 0;

  constructor(cfg: OpenAiChatConfig) {
    this.cfg = cfg;
    this.url = `${checkBaseUrl(cfg.baseUrl)}/chat/completions`;
    this.budget = cfg.budget ?? { waitedMs: 0 };
  }

  private headers(): Record<string, string> {
    const { key, authHeader } = this.cfg;
    if (!key || authHeader === 'none') return {};
    return authHeader === 'api-key' ? { 'api-key': key } : { authorization: `Bearer ${key}` };
  }

  /** The request body; exported through the adapter for golden request tests. */
  buildBody(req: Omit<CompleteRequest, 'signal'>): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: wireMessages(req.system, req.messages, this.cfg.replayReasoningContent),
      [this.cfg.tokenField]: req.maxOutputTokens,
    };
    if (req.tools.length > 0) body.tools = wireTools(req.tools);
    if (this.cfg.reasoningEffort) body.reasoning_effort = this.cfg.reasoningEffort;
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
        classify: classifyChatError,
        ...(this.cfg.timeoutMs ? { timeoutMs: this.cfg.timeoutMs } : {}),
      },
      this.budget,
    );
    return this.parse(res.json, req.model, JSON.stringify(body).length);
  }

  /** Maps a 2xx answer to the neutral result. */
  parse(json: unknown, requestedModel: string, requestChars: number): CompleteResult {
    if (!isObject(json)) throw new RequestError(0, 'The provider sent an answer in an unexpected shape.');
    if (isObject(json.error)) {
      const { message } = errorFields(json);
      throw new RequestError(0, `The provider reported an error: ${providerMessage(message, this.cfg.key)}`.trim());
    }
    const choice = Array.isArray(json.choices) && isObject(json.choices[0]) ? json.choices[0] : null;
    const message = choice && isObject(choice.message) ? choice.message : null;
    if (!choice || !message) throw new RequestError(0, 'The provider sent an answer without a message.');

    const text = typeof message.content === 'string' ? message.content : '';
    const calls: ToolCall[] = [];
    const rawCalls: WireToolCall[] = [];
    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        const fn = isObject(tc) && isObject(tc.function) ? tc.function : null;
        const name = fn && typeof fn.name === 'string' ? fn.name : '';
        const argText = fn && typeof fn.arguments === 'string' ? fn.arguments : fn && isObject(fn.arguments) ? JSON.stringify(fn.arguments) : '';
        const id = isObject(tc) && typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : `c${++this.generatedIds}`;
        const call: ToolCall = { id, name, args: undefined };
        try {
          call.args = argText.trim() === '' ? {} : (JSON.parse(argText) as unknown);
        } catch (e) {
          call.argsError = `arguments are not valid JSON (${e instanceof Error ? e.message.slice(0, 80) : 'parse error'})`;
        }
        if (name === '') call.argsError = 'the call has no tool name';
        calls.push(call);
        rawCalls.push({ id, type: 'function', function: { name, arguments: argText } });
      }
    }
    const raw: Record<string, unknown> = { ...message, ...(rawCalls.length > 0 ? { tool_calls: rawCalls } : {}) };
    const assistant: AssistantMsg = { role: 'assistant', text, calls, raw };

    const finish = choice.finish_reason;
    let stop: StopKind;
    const refused = typeof message.refusal === 'string' && message.refusal.length > 0;
    if (refused || finish === 'content_filter') stop = 'filtered';
    else if (finish === 'length') stop = 'length';
    else if (calls.length > 0 && (finish === 'tool_calls' || finish === 'stop' || finish === 'function_call' || finish === null || finish === undefined)) {
      stop = calls.some((c) => c.argsError !== undefined) ? 'malformed' : 'tools';
    } else if (finish === 'stop' || finish === null || finish === undefined) stop = 'end';
    else if (finish === 'tool_calls') stop = 'malformed'; // says tools, sent none
    else throw new RequestError(0, `The provider ended the turn with an unknown reason "${String(finish).slice(0, 40)}".`);

    const { usage, estimated } = readUsage(json, requestChars, text.length + rawCalls.reduce((n, c) => n + c.function.arguments.length, 0));
    const answered = typeof json.model === 'string' && json.model.length > 0 ? json.model : requestedModel;
    return { message: assistant, usage, usageEstimated: estimated, answeredBy: { model: answered, fallbackFrom: null }, stop };
  }
}
