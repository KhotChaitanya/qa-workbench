// Native Gemini adapter (design §3.4b).
//
// `POST <base>/v1beta/models/<model>:generateContent` with `x-goog-api-key`.
// Gemini 3+ signs function calls: the model turn's parts are stored as `raw`
// and sent back verbatim, never merged, split or rebuilt, so the
// `thoughtSignature` on the first functionCall part goes back as required.
// Facts: generate-content reference read 28 and 29 Dec 2026 (§7 c); the error
// detail shapes (API_KEY_INVALID, per-day QuotaFailure, RetryInfo) are not in
// the docs and stay [inferred] until a recorded exchange confirms them.

import { HttpClient, checkBaseUrl, checkPathModelId, errorFields, providerMessage, type ClassifyInput, type RetryBudget } from './http';
import type { ReasoningEffort } from './openaiChat';
import {
  AuthError,
  QuotaError,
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

export const GEMINI_PRESET = {
  id: 'gemini',
  label: 'Google Gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  /** The models take 1M tokens; a lower default keeps the cost of one job down. The QA may raise it. */
  contextTokens: 200_000,
  help: 'Create a key in Google AI Studio. Quotas belong to the Google Cloud project of the key.',
} as const;

export interface GeminiConfig {
  http: HttpClient;
  baseUrl: string;
  key: string;
  reasoningEffort: ReasoningEffort;
  timeoutMs?: number;
  budget?: RetryBudget;
}

/** Ids we generate for calls Gemini sent without one; never sent back (G3 m2). */
export const GENERATED_ID_PREFIX = 'qawb-call-';

export const GEMINI_AUTH_TEXT = 'Google rejected the API key (invalid or expired). Check the key in Settings.';
export const GEMINI_LEAKED_TEXT = 'Google blocked this API key because it was reported as leaked. Create a new key in Google AI Studio.';
export const GEMINI_DAILY_TEXT = 'The daily quota of this Google project is used up. It resets at midnight Pacific time, or choose another AI profile.';
export const GEMINI_MODEL_TEXT = 'The model was not found or is not available to this key.';
export const SIGNATURE_TEXT = 'Gemini reported a missing thought signature: the app sent back a changed model turn. This is a bug in QA Workbench.';

const MALFORMED_REASONS = new Set(['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS', 'MALFORMED_RESPONSE']);
const FILTER_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** google.rpc details of an error body: reasons (ErrorInfo), quota ids (QuotaFailure), retry delay (RetryInfo). */
export function googleDetails(body: unknown): { reasons: string[]; quotaIds: string[]; retryDelayMs: number | null } {
  const out = { reasons: [] as string[], quotaIds: [] as string[], retryDelayMs: null as number | null };
  const err = isObject(body) && isObject(body.error) ? body.error : null;
  const details = err && Array.isArray(err.details) ? err.details : [];
  for (const d of details) {
    if (!isObject(d)) continue;
    if (typeof d.reason === 'string') out.reasons.push(d.reason);
    if (Array.isArray(d.violations)) for (const v of d.violations) if (isObject(v) && typeof v.quotaId === 'string') out.quotaIds.push(v.quotaId);
    if (typeof d.retryDelay === 'string') {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay.trim());
      if (m) out.retryDelayMs = Math.ceil(Number(m[1]) * 1000);
    }
  }
  return out;
}

/** Gemini error rules, reason first (G3 M1), before the generic mapping of §3.2. */
export function classifyGeminiError(input: ClassifyInput): ProviderError | null {
  const { reasons, quotaIds, retryDelayMs } = googleDetails(input.body);
  const { message } = errorFields(input.body);
  if (reasons.some((r) => r === 'API_KEY_INVALID' || r === 'API_KEY_EXPIRED') || /api key (not valid|expired|invalid)/i.test(message)) {
    return new AuthError(input.status === 403 ? 403 : 401, GEMINI_AUTH_TEXT);
  }
  if (input.status === 403 && /leaked/i.test(message)) return new AuthError(403, GEMINI_LEAKED_TEXT);
  if (input.status === 429) {
    if (quotaIds.some((q) => /perday/i.test(q))) return new QuotaError(GEMINI_DAILY_TEXT, { retryAfterMs: null, retryable: false });
    const shown = providerMessage(message, input.secret);
    return new QuotaError(`Google is rate-limiting requests (HTTP 429)${shown ? `: ${shown}` : ''}`, { retryAfterMs: retryDelayMs, retryable: true });
  }
  if (input.status === 404) return new RequestError(404, GEMINI_MODEL_TEXT);
  return null;
}

// ---- Wire shapes -----------------------------------------------------------

type Part = Record<string, unknown>;
interface Content {
  role: 'user' | 'model';
  parts: Part[];
}

function callPart(c: ToolCall): Part {
  return { functionCall: { name: c.name, args: isObject(c.args) ? c.args : {}, ...(c.id.startsWith(GENERATED_ID_PREFIX) ? {} : { id: c.id }) } };
}

/** The model turn as sent back: the stored parts verbatim; only a turn without stored parts is rebuilt. */
export function replayModel(msg: AssistantMsg): Content {
  const raw = isObject(msg.raw) && Array.isArray(msg.raw.parts) ? (msg.raw.parts as Part[]) : null;
  if (raw && raw.length > 0) return { role: 'model', parts: raw };
  const parts: Part[] = [];
  if (msg.text) parts.push({ text: msg.text });
  for (const c of msg.calls) parts.push(callPart(c));
  return { role: 'model', parts: parts.length > 0 ? parts : [{ text: '' }] };
}

export function wireContents(messages: Msg[]): Content[] {
  const out: Content[] = [];
  const pushUser = (parts: Part[]): void => {
    // Tool results and an engine nudge after them form one user turn.
    const last = out[out.length - 1];
    if (last && last.role === 'user') last.parts.push(...parts);
    else out.push({ role: 'user', parts });
  };
  for (const m of messages) {
    if (m.role === 'user') pushUser([{ text: m.text }]);
    else if (m.role === 'assistant') out.push(replayModel(m));
    else {
      pushUser(
        m.results.map((r) => ({
          functionResponse: {
            name: r.name,
            ...(r.callId.startsWith(GENERATED_ID_PREFIX) ? {} : { id: r.callId }),
            response: r.isError ? { error: r.text } : { result: r.text },
          },
        })),
      );
    }
  }
  return out;
}

function wireTools(tools: ToolSpec[]): unknown[] {
  if (tools.length === 0) return [];
  return [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }];
}

const LEVELS: Record<'low' | 'medium' | 'high', string> = { low: 'LOW', medium: 'MEDIUM', high: 'HIGH' };

/** usageMetadata: promptTokenCount includes cached tokens; thoughts are counted apart from the answer. */
export function readGeminiUsage(body: Record<string, unknown>, requestChars: number, outputChars: number): { usage: Usage; estimated: boolean } {
  const u = isObject(body.usageMetadata) ? body.usageMetadata : null;
  if (!u || typeof u.promptTokenCount !== 'number') {
    return { usage: { input: Math.ceil(requestChars / 4), cachedInput: 0, cacheWrite: 0, output: Math.ceil(outputChars / 4) }, estimated: true };
  }
  const prompt = num(u.promptTokenCount) + num(u.toolUsePromptTokenCount);
  const cached = Math.min(prompt, num(u.cachedContentTokenCount));
  return { usage: { input: prompt - cached, cachedInput: cached, cacheWrite: 0, output: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount) }, estimated: false };
}

// ---- Adapter ---------------------------------------------------------------

export class GeminiAdapter implements ProviderAdapter {
  private readonly cfg: GeminiConfig;
  private readonly base: string;
  private readonly budget: RetryBudget;
  private generated = 0;

  constructor(cfg: GeminiConfig) {
    this.cfg = cfg;
    this.base = checkBaseUrl(cfg.baseUrl);
    this.budget = cfg.budget ?? { waitedMs: 0 };
  }

  url(model: string): string {
    const id = checkPathModelId(model.replace(/^models\//, ''));
    return `${this.base}/v1beta/models/${id}:generateContent`;
  }

  buildBody(req: Omit<CompleteRequest, 'signal'>): Record<string, unknown> {
    const generationConfig: Record<string, unknown> = { maxOutputTokens: req.maxOutputTokens };
    if (this.cfg.reasoningEffort) generationConfig.thinkingConfig = { thinkingLevel: LEVELS[this.cfg.reasoningEffort] };
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: wireContents(req.messages),
      generationConfig,
    };
    const tools = wireTools(req.tools);
    if (tools.length > 0) {
      body.tools = tools;
      body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    }
    return body;
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const body = this.buildBody(req);
    const res = await this.cfg.http.request(
      {
        method: 'POST',
        url: this.url(req.model),
        headers: { 'x-goog-api-key': this.cfg.key },
        body,
        secret: this.cfg.key,
        model: req.model,
        signal: req.signal,
        classify: classifyGeminiError,
        ...(this.cfg.timeoutMs ? { timeoutMs: this.cfg.timeoutMs } : {}),
      },
      this.budget,
    );
    return this.parse(res.json, req.model, JSON.stringify(body).length);
  }

  parse(json: unknown, requestedModel: string, requestChars: number): CompleteResult {
    if (!isObject(json)) throw new RequestError(0, 'Gemini sent an answer in an unexpected shape.');
    const answered = typeof json.modelVersion === 'string' && json.modelVersion.length > 0 ? json.modelVersion : requestedModel;
    const candidate = Array.isArray(json.candidates) && isObject(json.candidates[0]) ? json.candidates[0] : null;
    if (!candidate) {
      const fb = isObject(json.promptFeedback) ? json.promptFeedback : null;
      if (fb && typeof fb.blockReason === 'string') {
        const { usage, estimated } = readGeminiUsage(json, requestChars, 0);
        return { message: { role: 'assistant', text: '', calls: [], raw: { parts: [] } }, usage, usageEstimated: estimated, answeredBy: { model: answered, fallbackFrom: null }, stop: 'filtered' };
      }
      throw new RequestError(0, 'Gemini sent an answer without a candidate.');
    }
    const content = isObject(candidate.content) ? candidate.content : null;
    const parts = content && Array.isArray(content.parts) ? (content.parts as unknown[]).filter(isObject) : [];
    const texts: string[] = [];
    const calls: ToolCall[] = [];
    let outChars = 0;
    for (const p of parts) {
      if (typeof p.text === 'string') {
        outChars += p.text.length;
        if (p.thought !== true) texts.push(p.text);
      }
      if (isObject(p.functionCall)) {
        const fc = p.functionCall;
        const name = typeof fc.name === 'string' ? fc.name : '';
        const id = typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : `${GENERATED_ID_PREFIX}${++this.generated}`;
        const call: ToolCall = { id, name, args: fc.args === undefined ? {} : fc.args };
        if (name === '') call.argsError = 'the call has no tool name';
        else if (!isObject(call.args)) call.argsError = 'the arguments are not a JSON object';
        outChars += JSON.stringify(fc.args ?? {}).length;
        calls.push(call);
      }
    }
    // Verbatim: the parts array exactly as received (thought signatures included).
    const message: AssistantMsg = { role: 'assistant', text: texts.join(''), calls, raw: { parts } };

    const reason = typeof candidate.finishReason === 'string' ? candidate.finishReason : 'STOP';
    let stop: StopKind;
    if (reason === 'MISSING_THOUGHT_SIGNATURE') throw new RequestError(0, SIGNATURE_TEXT);
    if (FILTER_REASONS.has(reason)) stop = 'filtered';
    else if (reason === 'MAX_TOKENS') stop = 'length';
    else if (MALFORMED_REASONS.has(reason)) stop = 'malformed';
    else if (reason === 'STOP' || reason === 'FINISH_REASON_UNSPECIFIED') {
      stop = calls.length === 0 ? 'end' : calls.some((c) => c.argsError !== undefined) ? 'malformed' : 'tools';
    } else throw new RequestError(0, `Gemini ended the turn with the reason "${reason.slice(0, 40)}".`);

    const { usage, estimated } = readGeminiUsage(json, requestChars, outChars);
    return { message, usage, usageEstimated: estimated, answeredBy: { model: answered, fallbackFrom: null }, stop };
  }
}
