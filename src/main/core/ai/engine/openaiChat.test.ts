import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AUTH_TEXT_401, BILLING_TEXT, BILLING_TEXT_402, CONTEXT_TEXT, HttpClient } from './http';
import {
  CHAT_PRESETS,
  MODEL_NOT_FOUND_TEXT,
  OpenAiChatAdapter,
  RESPONSES_ONLY_TEXT,
  chatPreset,
  readUsage,
  type OpenAiChatConfig,
} from './openaiChat';
import { createReplayFetch, parseRecording, type Recording } from './recording';
import { AuthError, QuotaError, RequestError, TransientError, type CompleteRequest, type Msg, type ToolSpec } from './types';

const KEY = 'sk-test-0123456789abcdefWXYZ';
const FIXTURES = join(__dirname, '__fixtures__', 'openai-chat');

function fixture(name: string): Recording {
  return parseRecording(JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')));
}

const TOOLS: ToolSpec[] = [
  {
    name: 'read_file',
    description: 'Read a workspace file.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
];

function setup(names: string[], over: Partial<OpenAiChatConfig> = {}) {
  const replay = createReplayFetch(names.map(fixture));
  const sleeps: number[] = [];
  const http = new HttpClient({
    fetch: replay.fetch,
    userAgent: 'QA-Workbench/test',
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const p = chatPreset('openai');
  const adapter = new OpenAiChatAdapter({
    http,
    baseUrl: p.baseUrl,
    key: KEY,
    authHeader: p.authHeader,
    tokenField: p.tokenField,
    replayReasoningContent: p.replayReasoningContent,
    reasoningEffort: null,
    ...over,
  });
  return { adapter, replay, sleeps };
}

function request(messages: Msg[] = [{ role: 'user', text: 'u' }]): CompleteRequest {
  return { model: 'gpt-test', system: 's', messages, tools: TOOLS, maxOutputTokens: 32768, signal: new AbortController().signal, firstChangedIndex: null };
}

describe('OpenAiChatAdapter: answers', () => {
  it('maps a tool call with usage incl. cached tokens and the answering model', async () => {
    const { adapter, replay } = setup(['tool-call']);
    const r = await adapter.complete(request());
    expect(r.stop).toBe('tools');
    expect(r.message.calls).toEqual([{ id: 'call_a1', name: 'read_file', args: { path: 'inputs/notes.md' } }]);
    expect(r.usage).toEqual({ input: 176, cachedInput: 1024, cacheWrite: 0, output: 80 });
    expect(r.usageEstimated).toBe(false);
    expect(r.answeredBy).toEqual({ model: 'gpt-test-2026-01-01', fallbackFrom: null });
    expect(replay.calls[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('reports a malformed turn when one of two parallel calls has invalid JSON', async () => {
    const r = await setup(['parallel-bad-json']).adapter.complete(request());
    expect(r.stop).toBe('malformed');
    expect(r.message.calls[0]).toEqual({ id: 'call_b1', name: 'read_file', args: { path: 'inputs/a.md' } });
    expect(r.message.calls[1]).toMatchObject({ id: 'call_b2', name: 'read_file', args: undefined });
    expect(r.message.calls[1]?.argsError).toMatch(/not valid JSON/);
  });

  it('maps length, content_filter, plain end and missing usage', async () => {
    const { adapter } = setup(['length', 'content-filter', 'end-text', 'missing-usage']);
    const len = await adapter.complete(request());
    expect([len.stop, len.message.text]).toEqual(['length', 'Partial answer that was cut']);
    expect((await adapter.complete(request())).stop).toBe('filtered');
    const end = await adapter.complete(request());
    expect([end.stop, end.message.text, end.message.calls]).toEqual(['end', 'All done.', []]);
    const noUsage = await adapter.complete(request());
    expect(noUsage.usageEstimated).toBe(true);
    expect(noUsage.usage.input).toBeGreaterThan(0);
    expect(noUsage.usage.output).toBe(Math.ceil('Done without usage.'.length / 4));
    expect(noUsage.answeredBy.model).toBe('qwen3:8b');
  });

  it('maps 401, 402, 404 model, insufficient_quota, context length and Responses-only errors', async () => {
    const { adapter } = setup(['401', '402', '404-model', '429-insufficient-quota', '400-context', '400-responses-only']);
    const e401 = await adapter.complete(request()).catch((e: unknown) => e);
    expect(e401).toBeInstanceOf(AuthError);
    expect((e401 as Error).message).toBe(AUTH_TEXT_401);
    const e402 = (await adapter.complete(request()).catch((e: unknown) => e)) as QuotaError;
    expect([e402.message, e402.retryable]).toEqual([BILLING_TEXT_402, false]);
    expect(await adapter.complete(request()).catch((e: unknown) => (e as Error).message)).toBe(MODEL_NOT_FOUND_TEXT);
    const quota = (await adapter.complete(request()).catch((e: unknown) => e)) as QuotaError;
    expect([quota.message, quota.retryable]).toEqual([BILLING_TEXT, false]);
    const ctx = (await adapter.complete(request()).catch((e: unknown) => e)) as RequestError;
    expect([ctx.message, ctx.reason]).toEqual([CONTEXT_TEXT, 'context']);
    expect(await adapter.complete(request()).catch((e: unknown) => (e as Error).message)).toBe(RESPONSES_ONLY_TEXT);
  });

  it('retries a 429 with the provider delay and a 500 with backoff, then succeeds', async () => {
    const { adapter, sleeps, replay } = setup(['429-rate', 'tool-call', '500', 'end-text']);
    expect((await adapter.complete(request())).stop).toBe('tools');
    expect((await adapter.complete(request())).stop).toBe('end');
    expect(sleeps).toEqual([1200, 2000]);
    expect(replay.remaining()).toBe(0);
  });

  it('gives up after the retries on repeated 500s', async () => {
    const { adapter } = setup(['500', '500', '500', '500', '500']);
    await expect(adapter.complete(request())).rejects.toBeInstanceOf(TransientError);
  });
});

describe('OpenAiChatAdapter.parse edge cases', () => {
  const adapter = setup([]).adapter;
  const ok = (choice: unknown, extra: Record<string, unknown> = {}) => ({ model: 'm', choices: [choice], ...extra });

  it('generates ids for calls without one, accepts object arguments and empty arguments', () => {
    const r = adapter.parse(
      ok({
        message: {
          content: '',
          tool_calls: [
            { type: 'function', function: { name: 'read_file', arguments: { path: 'x' } } },
            { id: '', function: { name: 'list_files', arguments: '' } },
          ],
        },
        finish_reason: 'stop',
      }),
      'm',
      10,
    );
    expect(r.stop).toBe('tools');
    expect(r.message.calls).toEqual([
      { id: 'c1', name: 'read_file', args: { path: 'x' } },
      { id: 'c2', name: 'list_files', args: {} },
    ]);
    expect((r.message.raw as { tool_calls: { id: string }[] }).tool_calls.map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('treats a refusal as filtered, a call without name as malformed, and tool_calls without calls as malformed', () => {
    expect(adapter.parse(ok({ message: { content: null, refusal: 'I cannot help' }, finish_reason: 'stop' }), 'm', 1).stop).toBe('filtered');
    const noName = adapter.parse(ok({ message: { tool_calls: [{ id: 'a', function: { arguments: '{}' } }] }, finish_reason: 'tool_calls' }), 'm', 1);
    expect([noName.stop, noName.message.calls[0]?.argsError]).toEqual(['malformed', 'the call has no tool name']);
    expect(adapter.parse(ok({ message: { content: 'x' }, finish_reason: 'tool_calls' }), 'm', 1).stop).toBe('malformed');
  });

  it('fails on an unknown finish reason, a missing message and an error inside a 200, with the key scrubbed', () => {
    expect(() => adapter.parse(ok({ message: { content: 'x' }, finish_reason: 'weird' }), 'm', 1)).toThrow('unknown reason "weird"');
    expect(() => adapter.parse({ choices: [] }, 'm', 1)).toThrow('without a message');
    expect(() => adapter.parse('text', 'm', 1)).toThrow('unexpected shape');
    expect(() => adapter.parse({ error: { message: `upstream failed for ${KEY}` } }, 'm', 1)).toThrow('The provider reported an error: upstream failed for ***');
  });
});

describe('readUsage', () => {
  it('reads DeepSeek cache hits and caps cached at the prompt size', () => {
    expect(readUsage({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 60 } }, 0, 0).usage).toEqual({
      input: 40,
      cachedInput: 60,
      cacheWrite: 0,
      output: 5,
    });
    expect(readUsage({ usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 50 } } }, 0, 0).usage.cachedInput).toBe(10);
    expect(readUsage({ usage: { prompt_tokens: -1, completion_tokens: 1 } }, 400, 40)).toEqual({
      usage: { input: 100, cachedInput: 0, cacheWrite: 0, output: 10 },
      estimated: true,
    });
  });
});

describe('golden requests', () => {
  const history: Msg[] = [
    { role: 'user', text: 'Write test cases.' },
    {
      role: 'assistant',
      text: '',
      calls: [
        { id: 'call_1', name: 'read_file', args: { path: 'a.md' } },
        { id: 'call_2', name: 'read_file', args: undefined, argsError: 'bad' },
      ],
      raw: {
        role: 'assistant',
        content: null,
        refusal: null,
        annotations: [],
        reasoning_content: 'thinking…',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path": "a.md"}' } },
          { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path": ' } },
        ],
      },
    },
    {
      role: 'tool',
      results: [
        { callId: 'call_1', name: 'read_file', text: '# A', isError: false },
        { callId: 'call_2', name: 'read_file', text: 'arguments were not valid JSON', isError: true },
      ],
    },
  ];

  it('builds the OpenAI request: allowlisted replay, provider argument text kept, invalid arguments as {}, errors marked', () => {
    const { adapter } = setup([]);
    expect(adapter.buildBody({ ...request(history) })).toEqual({
      model: 'gpt-test',
      max_completion_tokens: 32768,
      messages: [
        { role: 'system', content: 's' },
        { role: 'user', content: 'Write test cases.' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path": "a.md"}' } },
            { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '# A' },
        { role: 'tool', tool_call_id: 'call_2', content: 'Error: arguments were not valid JSON' },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'read_file', description: 'Read a workspace file.', parameters: TOOLS[0]!.parameters },
        },
      ],
    });
  });

  it('replays reasoning_content only for DeepSeek and sends reasoning_effort only when chosen', () => {
    const deepseek = setup([], { replayReasoningContent: true, tokenField: 'max_tokens' }).adapter.buildBody(request(history));
    expect((deepseek.messages as { reasoning_content?: string }[])[2]?.reasoning_content).toBe('thinking…');
    expect(deepseek.max_tokens).toBe(32768);
    expect('max_completion_tokens' in deepseek).toBe(false);
    const effort = setup([], { reasoningEffort: 'high' }).adapter.buildBody(request());
    expect(effort.reasoning_effort).toBe('high');
    expect('reasoning_effort' in setup([]).adapter.buildBody(request())).toBe(false);
  });

  it('never sends strict, tool_choice or parallel_tool_calls, and omits tools when there are none', () => {
    const body = setup([]).adapter.buildBody({ ...request(), tools: [] });
    expect(Object.keys(body).sort()).toEqual(['max_completion_tokens', 'messages', 'model']);
    expect(JSON.stringify(setup([]).adapter.buildBody(request()))).not.toMatch(/strict|tool_choice|parallel_tool_calls/);
  });

  it('sends each preset to its URL with its auth header and token field', async () => {
    for (const p of CHAT_PRESETS) {
      const base = p.baseUrl || 'https://gateway.example.test/v1';
      const rec = fixture('end-text');
      rec.request.url = `${base}/chat/completions`;
      const replay = createReplayFetch([rec]);
      const http = new HttpClient({ fetch: replay.fetch, userAgent: 'ua' });
      const key = p.authHeader === 'none' ? null : KEY;
      const adapter = new OpenAiChatAdapter({
        http,
        baseUrl: base,
        key,
        authHeader: p.authHeader,
        tokenField: p.tokenField,
        replayReasoningContent: p.replayReasoningContent,
        reasoningEffort: null,
      });
      await adapter.complete(request());
      const sent = replay.calls[0]!;
      const auth = Object.keys(sent.headers).filter((h) => ['authorization', 'api-key'].includes(h));
      expect(auth, p.id).toEqual(p.authHeader === 'bearer' ? ['authorization'] : p.authHeader === 'api-key' ? ['api-key'] : []);
      expect((sent.body as Record<string, unknown>)[p.tokenField], p.id).toBe(32768);
    }
  });

  it('refuses an unknown preset and a bad base URL', () => {
    expect(() => chatPreset('nope')).toThrow('Unknown provider preset');
    expect(() => setup([], { baseUrl: 'http://remote.example.test/v1' })).toThrow(RequestError);
  });
});
