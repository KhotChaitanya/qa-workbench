import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AUTH_TEXT_401, BILLING_TEXT, CONTEXT_TEXT, HttpClient, type HttpLogEntry } from './http';
import { MODEL_NOT_FOUND_TEXT } from './openaiChat';
import {
  ENCRYPTED_CONTENT_TEXT,
  GENERATED_CALL_PREFIX,
  OpenAiResponsesAdapter,
  RESPONSES_PRESETS,
  responsesPreset,
  type OpenAiResponsesConfig,
} from './openaiResponses';
import { createReplayFetch, parseRecording, type Recording } from './recording';
import { AuthError, QuotaError, RequestError, TransientError, type CompleteRequest, type Msg, type ToolSpec } from './types';

const KEY = 'sk-test-0123456789abcdefghijklmnop';
const FIXTURES = join(__dirname, '__fixtures__', 'openai-responses');
const fixture = (n: string): Recording => parseRecording(JSON.parse(readFileSync(join(FIXTURES, `${n}.json`), 'utf8')));
const recordedOutput = (n: string): unknown[] => (fixture(n).response.body as { output: unknown[] }).output;

const TOOLS: ToolSpec[] = [
  { name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'list_files', description: 'List files.', parameters: { type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] } },
];

function setup(names: string[], over: Partial<OpenAiResponsesConfig> = {}) {
  const replay = createReplayFetch(names.map(fixture));
  const sleeps: number[] = [];
  const log: HttpLogEntry[] = [];
  const http = new HttpClient({ fetch: replay.fetch, userAgent: 'ua', random: () => 0.5, sleep: async (ms) => void sleeps.push(ms), log: (e) => void log.push(e) });
  const p = responsesPreset('openai-responses');
  const adapter = new OpenAiResponsesAdapter({ http, baseUrl: p.baseUrl, key: KEY, authHeader: p.authHeader, statelessFields: p.statelessFields, reasoningEffort: null, ...over });
  return { adapter, replay, sleeps, log };
}

const req = (messages: Msg[] = [{ role: 'user', text: 'u' }], over: Partial<CompleteRequest> = {}): CompleteRequest => ({
  model: 'gpt-test',
  system: 'sys',
  messages,
  tools: TOOLS,
  maxOutputTokens: 32768,
  signal: new AbortController().signal,
  firstChangedIndex: null,
  ...over,
});

const errorOf = (p: Promise<unknown>): Promise<unknown> => p.catch((x: unknown) => x);

describe('OpenAiResponsesAdapter: answers', () => {
  it('maps a function call, usage (cached part of input), the answering model; key in the header only', async () => {
    const { adapter, replay, log } = setup(['tool-call']);
    const r = await adapter.complete(req());
    expect(r.stop).toBe('tools');
    expect(r.message.calls).toEqual([{ id: 'call_t01', name: 'read_file', args: { path: 'inputs/notes.md' } }]);
    expect(r.usage).toEqual({ input: 904, cachedInput: 4096, cacheWrite: 0, output: 200 });
    expect(r.answeredBy).toEqual({ model: 'gpt-test-2026-01-01', fallbackFrom: null });
    expect(r.message.raw).toEqual({ output: recordedOutput('tool-call') });
    expect(replay.calls[0]!.url).toBe('https://api.openai.com/v1/responses');
    expect(replay.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(replay.calls[0]!.body)).not.toContain(KEY);
    expect(log[0]).toMatchObject({ status: 200, requestId: 'req_resp01' });
  });

  it('splits cache writes out of input so the parts add up to input_tokens', async () => {
    const r = await setup(['two-calls']).adapter.complete(req());
    expect(r.usage).toEqual({ input: 880, cachedInput: 4096, cacheWrite: 1024, output: 300 });
    expect(r.usage.input + r.usage.cachedInput + r.usage.cacheWrite).toBe(6000);
    expect(r.message.calls.map((c) => c.id)).toEqual(['call_t02', 'call_t03']);
  });

  it('maps invalid JSON arguments to malformed, a text answer to end, and estimates missing usage', async () => {
    const { adapter } = setup(['invalid-arguments', 'end-text', 'no-usage']);
    const bad = await adapter.complete(req());
    expect(bad.stop).toBe('malformed');
    expect(bad.message.calls[0]!.argsError).toMatch(/^arguments are not valid JSON/);
    const end = await adapter.complete(req());
    expect([end.stop, end.message.text, end.message.calls]).toEqual(['end', 'Done. All written.', []]);
    expect((await adapter.complete(req())).usageEstimated).toBe(true);
  });

  it('maps incomplete reasons, a refusal part, a failed response and unknown states', async () => {
    const { adapter } = setup(['incomplete-max-tokens', 'incomplete-content-filter', 'refusal', 'incomplete-deadline', 'failed']);
    const cut = await adapter.complete(req());
    expect([cut.stop, cut.message.calls.length]).toEqual(['length', 1]);
    expect((await adapter.complete(req())).stop).toBe('filtered');
    expect((await adapter.complete(req())).stop).toBe('filtered');
    await expect(adapter.complete(req())).rejects.toThrow('"reasoning_deadline_exceeded"');
    await expect(adapter.complete(req())).rejects.toThrow('The model failed to generate a response.');
    expect(() => adapter.parse({ status: 'queued', output: [] }, 'm', 1)).toThrow('status "queued"');
    expect(() => adapter.parse({ status: 'cancelled', output: [] }, 'm', 1)).toThrow('cancelled');
    expect(() => adapter.parse('x', 'm', 1)).toThrow(RequestError);
  });

  it('scrubs the key from an error inside a 200 and flags non-object arguments', () => {
    const { adapter } = setup([]);
    const msg = (() => {
      try {
        adapter.parse({ status: 'failed', error: { message: `bad ${KEY}` } }, 'm', 1);
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    })();
    expect(msg).toContain('***');
    expect(msg).not.toContain(KEY.slice(0, 12));
    const r = adapter.parse({ status: 'completed', output: [{ type: 'function_call', call_id: 'c', name: 'read_file', arguments: '[1]' }] }, 'm', 1);
    expect([r.stop, r.message.calls[0]!.argsError]).toEqual(['malformed', 'the arguments are not a JSON object']);
  });

  it('gives a call without call_id an id and stores it on the item, so the output matches', () => {
    const { adapter } = setup([]);
    const r = adapter.parse({ status: 'completed', output: [{ type: 'function_call', name: 'list_files', arguments: '{"dir":"inputs"}' }] }, 'm', 1);
    const id = r.message.calls[0]!.id;
    expect(id.startsWith(GENERATED_CALL_PREFIX)).toBe(true);
    expect(r.message.raw).toEqual({ output: [{ type: 'function_call', name: 'list_files', arguments: '{"dir":"inputs"}', call_id: id }] });
  });
});

describe('OpenAiResponsesAdapter: errors', () => {
  it('maps invalid encrypted content (our bug), context, 401 and 404', async () => {
    const { adapter } = setup(['400-invalid-encrypted-content', '400-context-length', '401', '404-model']);
    expect(((await errorOf(adapter.complete(req()))) as Error).message).toBe(ENCRYPTED_CONTENT_TEXT);
    const ctx = (await errorOf(adapter.complete(req()))) as RequestError;
    expect([ctx.message, ctx.reason]).toEqual([CONTEXT_TEXT, 'context']);
    const auth = await errorOf(adapter.complete(req()));
    expect([auth instanceof AuthError, (auth as Error).message]).toEqual([true, AUTH_TEXT_401]);
    expect(((await errorOf(adapter.complete(req()))) as Error).message).toBe(MODEL_NOT_FOUND_TEXT);
  });

  it('retries a rate limit after retry-after-ms; billing codes are never retried', async () => {
    const { adapter, sleeps } = setup(['429-rate-limit', 'end-text', '429-insufficient-quota', '429-project-spend-limit']);
    expect((await adapter.complete(req())).stop).toBe('end');
    expect(sleeps).toEqual([1_500]);
    for (let i = 0; i < 2; i++) {
      const q = (await errorOf(adapter.complete(req()))) as QuotaError;
      expect([q instanceof QuotaError, q.message, q.retryable]).toEqual([true, BILLING_TEXT, false]);
    }
    expect(sleeps).toEqual([1_500]);
  });

  it('stops on x-should-retry: false', async () => {
    const { adapter, sleeps, replay } = setup(['503-no-retry']);
    await expect(adapter.complete(req())).rejects.toBeInstanceOf(TransientError);
    expect([sleeps, replay.calls.length]).toEqual([[], 1]);
  });
});

describe('OpenAiResponsesAdapter: requests', () => {
  it('builds the stateless request: instructions, strict:false tools, store:false, encrypted reasoning; never state or tool_choice', () => {
    expect(setup([]).adapter.buildBody(req())).toEqual({
      model: 'gpt-test',
      instructions: 'sys',
      input: [{ type: 'message', role: 'user', content: 'u' }],
      max_output_tokens: 32768,
      tools: [
        { type: 'function', name: 'read_file', description: 'Read a file.', parameters: TOOLS[0]!.parameters, strict: false },
        { type: 'function', name: 'list_files', description: 'List files.', parameters: TOOLS[1]!.parameters, strict: false },
      ],
      store: false,
      include: ['reasoning.encrypted_content'],
    });
  });

  it('applies the presets: Ollama sends no store/include and no auth; effort and the 16-token floor', () => {
    const ollama = responsesPreset('ollama-responses');
    const o = setup([], { baseUrl: ollama.baseUrl, key: null, authHeader: ollama.authHeader, statelessFields: ollama.statelessFields }).adapter;
    const body = o.buildBody(req());
    expect(['store' in body, 'include' in body]).toEqual([false, false]);
    expect(o.headers()).toEqual({});
    const e = setup([], { reasoningEffort: 'low' }).adapter.buildBody(req(undefined, { maxOutputTokens: 4 }));
    expect([e.reasoning, e.max_output_tokens]).toEqual([{ effort: 'low' }, 16]);
    expect(RESPONSES_PRESETS.map((p) => p.id)).toEqual(['openai-responses', 'openrouter-responses', 'ollama-responses', 'custom-responses']);
    expect(responsesPreset('openrouter-responses').statelessFields).toBe(true);
    expect(() => responsesPreset('lmstudio')).toThrow(RequestError);
  });

  it('replays whole output items unchanged and in order, outputs by call_id, the nudge after them', async () => {
    const { adapter, replay } = setup(['two-calls', 'tool-call', 'end-text']);
    const messages: Msg[] = [{ role: 'user', text: 'Task' }];
    const t1 = await adapter.complete(req(messages));
    messages.push(t1.message, {
      role: 'tool',
      results: [
        { callId: 'call_t02', name: 'read_file', text: '# A', isError: false },
        { callId: 'call_t03', name: 'list_files', text: 'inputs/x does not exist.', isError: true },
      ],
    });
    messages.push({ role: 'user', text: 'nudge' });
    const t2 = await adapter.complete(req(messages));
    messages.push(t2.message, { role: 'tool', results: [{ callId: 'call_t01', name: 'read_file', text: 'notes', isError: false }] });
    await adapter.complete(req(messages));

    const sent = (replay.calls[2]!.body as { input: unknown[] }).input;
    const one = recordedOutput('two-calls');
    const two = recordedOutput('tool-call');
    expect(JSON.stringify(sent)).toBe(
      JSON.stringify([
        { type: 'message', role: 'user', content: 'Task' },
        ...one,
        { type: 'function_call_output', call_id: 'call_t02', output: '# A' },
        { type: 'function_call_output', call_id: 'call_t03', output: 'Error: inputs/x does not exist.' },
        { type: 'message', role: 'user', content: 'nudge' },
        ...two,
        { type: 'function_call_output', call_id: 'call_t01', output: 'notes' },
      ]),
    );
  });

  it('replays a message item with its phase, drops other item types, and rebuilds a turn without stored items', async () => {
    const { adapter } = setup(['end-text']);
    const end = await adapter.complete(req());
    const body = adapter.buildBody(
      req([
        { role: 'user', text: 'u' },
        end.message,
        { role: 'user', text: 'nudge' },
        { role: 'assistant', text: '', calls: [], raw: { output: [{ type: 'web_search_call', id: 'ws' }] } },
        { role: 'assistant', text: 'ok', calls: [{ id: 'c9', name: 'read_file', args: { path: 'x' } }, { id: 'c10', name: 'read_file', args: null, argsError: 'bad' }], raw: null },
      ]),
    );
    const input = body.input as Record<string, unknown>[];
    expect(JSON.stringify(input.slice(1, 3))).toBe(JSON.stringify(recordedOutput('end-text')));
    expect((input[2] as { phase?: string }).phase).toBe('final_answer');
    expect(input.slice(4)).toEqual([
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { type: 'function_call', call_id: 'c9', name: 'read_file', arguments: '{"path":"x"}' },
      { type: 'function_call', call_id: 'c10', name: 'read_file', arguments: '{}' },
    ]);
  });

  it('checks the base URL', () => {
    expect(() => setup([], { baseUrl: 'http://api.example.com/v1' })).toThrow();
    expect(setup([], { baseUrl: 'http://localhost:11434/v1' }).adapter.headers().authorization).toBe(`Bearer ${KEY}`);
  });
});
