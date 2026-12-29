import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ANTHROPIC_MODEL_TEXT,
  ANTHROPIC_PRESET,
  ANTHROPIC_VERSION,
  AnthropicAdapter,
  BINDING_TEXT,
  FALLBACK_BETA,
  NOT_RUN_TEXT,
  ThinkingBindingError,
  type AnthropicConfig,
} from './anthropic';
import { AUTH_TEXT_401, BILLING_TEXT, BILLING_TEXT_402, CONTEXT_TEXT, HttpClient, type HttpLogEntry } from './http';
import { createReplayFetch, parseRecording, type Recording } from './recording';
import { AuthError, QuotaError, RequestError, TransientError, type AssistantMsg, type CompleteRequest, type Msg, type ToolSpec } from './types';

const KEY = 'anthropicTestKey-0123456789abcdefghij';
const FIXTURES = join(__dirname, '__fixtures__', 'anthropic');
const fixture = (n: string): Recording => parseRecording(JSON.parse(readFileSync(join(FIXTURES, `${n}.json`), 'utf8')));
const recordedContent = (n: string): unknown[] => (fixture(n).response.body as { content: unknown[] }).content;

const TOOLS: ToolSpec[] = [
  { name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'list_files', description: 'List files.', parameters: { type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] } },
];

function setup(names: string[], over: Partial<AnthropicConfig> = {}) {
  const replay = createReplayFetch(names.map(fixture));
  const sleeps: number[] = [];
  const log: HttpLogEntry[] = [];
  const http = new HttpClient({ fetch: replay.fetch, userAgent: 'ua', random: () => 0.5, sleep: async (ms) => void sleeps.push(ms), log: (e) => void log.push(e) });
  const adapter = new AnthropicAdapter({ http, preset: 'anthropic', baseUrl: ANTHROPIC_PRESET.baseUrl, key: KEY, reasoningEffort: null, ...over });
  return { adapter, replay, sleeps, log };
}

const req = (messages: Msg[] = [{ role: 'user', text: 'u' }], over: Partial<CompleteRequest> = {}): CompleteRequest => ({
  model: 'claude-test',
  system: 'sys',
  messages,
  tools: TOOLS,
  maxOutputTokens: 32768,
  signal: new AbortController().signal,
  firstChangedIndex: null,
  ...over,
});

type Sent = { messages: { role: string; content: Record<string, unknown>[] }[] };
const types = (blocks: Record<string, unknown>[]): unknown[] => blocks.map((b) => b.type);
const errorOf = (p: Promise<unknown>): Promise<unknown> => p.catch((x: unknown) => x);

describe('AnthropicAdapter: answers', () => {
  it('maps a tool call, usage with cache fields, the answering model and the request id; key in the header only', async () => {
    const { adapter, replay, log } = setup(['tool-call']);
    const r = await adapter.complete(req());
    expect(r.stop).toBe('tools');
    expect(r.message.text).toBe('I will read the notes.');
    expect(r.message.calls).toEqual([{ id: 'toolu_t01', name: 'read_file', args: { path: 'inputs/notes.md' } }]);
    expect(r.usage).toEqual({ input: 900, cachedInput: 4096, cacheWrite: 2048, output: 150 });
    expect(r.answeredBy).toEqual({ model: 'claude-test', fallbackFrom: null });
    const call = replay.calls[0]!;
    expect(call.url).toBe('https://api.anthropic.com/v1/messages');
    expect(call.headers).toMatchObject({ 'x-api-key': KEY, 'anthropic-version': ANTHROPIC_VERSION, 'anthropic-beta': FALLBACK_BETA });
    expect(JSON.stringify(call.body)).not.toContain(KEY);
    expect(log[0]).toMatchObject({ status: 200, outcome: 'ok', requestId: 'req_test01' });
  });

  it('passes both calls of a turn through; schema checks are the engine’s', async () => {
    const r = await setup(['two-calls']).adapter.complete(req());
    expect([r.stop, r.message.calls.map((c) => c.args)]).toEqual(['tools', [{ path: 'inputs/a.md' }, { pth: 'inputs/b.md' }]]);
  });

  it('reports a fallback answer: answering model and the profile model it replaced', async () => {
    const r = await setup(['fallback-answer']).adapter.complete(req());
    expect(r.answeredBy).toEqual({ model: 'claude-fallback-test', fallbackFrom: 'claude-test' });
    expect(r.message.raw).toEqual({ content: recordedContent('fallback-answer') });
  });

  it('maps end, cut-off (calls kept for the engine), refusal, a call in an end_turn turn and missing usage', async () => {
    const { adapter } = setup(['end-text', 'max-tokens-partial', 'refusal', 'end-turn-with-call']);
    const end = await adapter.complete(req());
    expect([end.stop, end.message.text]).toEqual(['end', 'Done. All written.']);
    const cut = await adapter.complete(req());
    expect([cut.stop, cut.message.calls.length, cut.message.calls[0]!.argsError]).toEqual(['length', 1, undefined]);
    expect((await adapter.complete(req())).stop).toBe('filtered');
    const stray = await adapter.complete(req());
    expect([stray.stop, stray.message.calls[0]!.argsError]).toEqual(['malformed', NOT_RUN_TEXT]);
    const noUsage = adapter.parse({ model: 'm', content: [{ type: 'text', text: 'abcd' }], stop_reason: 'end_turn' }, 'm', 40);
    expect([noUsage.usageEstimated, noUsage.usage]).toEqual([true, { input: 10, cachedInput: 0, cacheWrite: 0, output: 1 }]);
  });

  it('fails on context exhaustion, a server timeout, an unknown stop reason and an error inside a 200', async () => {
    const ctx = (await errorOf(setup(['context-window-stop']).adapter.complete(req()))) as RequestError;
    expect([ctx.message, ctx.reason]).toEqual([CONTEXT_TEXT, 'context']);
    const { adapter } = setup([]);
    expect(() => adapter.parse({ content: [], stop_reason: 'server_timeout' }, 'm', 1)).toThrow(TransientError);
    expect(() => adapter.parse({ content: [], stop_reason: 'compaction' }, 'm', 1)).toThrow('reason "compaction"');
    expect(() => adapter.parse({ content: [], stop_reason: null }, 'm', 1)).toThrow('reason "none"');
    const paused = adapter.parse({ content: [{ type: 'tool_use', id: 't', name: 'read_file', input: {} }], stop_reason: 'pause_turn' }, 'm', 1);
    expect([paused.stop, paused.message.calls[0]!.argsError]).toEqual(['malformed', NOT_RUN_TEXT]);
    const bad = adapter.parse({ content: [{ type: 'tool_use', id: 't', name: 'read_file', input: 'x' }], stop_reason: 'tool_use' }, 'm', 1);
    expect([bad.stop, bad.message.calls[0]!.argsError]).toEqual(['malformed', 'the arguments are not a JSON object']);
    const leak = (() => {
      try {
        adapter.parse({ type: 'error', error: { type: 'api_error', message: `bad key ${KEY}` } }, 'm', 1);
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    })();
    expect(leak).toContain('***');
    expect(leak).not.toContain(KEY.slice(0, 12));
  });
});

describe('AnthropicAdapter: errors', () => {
  it('maps 401, 402, 404 and the spend cap to fixed texts; none is retried', async () => {
    const { adapter, sleeps } = setup(['401', '402', '404', '429-spend-cap']);
    const auth = await errorOf(adapter.complete(req()));
    expect([auth instanceof AuthError, (auth as Error).message]).toEqual([true, AUTH_TEXT_401]);
    const bill = (await errorOf(adapter.complete(req()))) as QuotaError;
    expect([bill.message, bill.retryable]).toEqual([BILLING_TEXT_402, false]);
    expect(((await errorOf(adapter.complete(req()))) as Error).message).toBe(ANTHROPIC_MODEL_TEXT);
    const cap = (await errorOf(adapter.complete(req()))) as QuotaError;
    expect([cap.message, cap.retryable]).toEqual([BILLING_TEXT, false]);
    expect(sleeps).toEqual([]);
  });

  it('maps "prompt is too long" and 413 to the context failure', async () => {
    const { adapter } = setup(['400-prompt-too-long', '413']);
    for (let i = 0; i < 2; i++) {
      const e = (await errorOf(adapter.complete(req()))) as RequestError;
      expect([e.message, e.reason]).toEqual([CONTEXT_TEXT, 'context']);
    }
  });

  it('retries a 429 after retry-after and a 529 with backoff', async () => {
    const { adapter, sleeps } = setup(['429-retry-after', 'end-text', '529', '529', '529', '529', '529']);
    expect((await adapter.complete(req())).stop).toBe('end');
    expect(sleeps).toEqual([7_000]);
    await expect(adapter.complete(req())).rejects.toBeInstanceOf(TransientError);
    expect(sleeps).toEqual([7_000, 2_000, 4_000, 8_000, 16_000]);
  });
});

describe('AnthropicAdapter: model lookup (Test connection, UA-11)', () => {
  const signal = new AbortController().signal;

  it('GETs /v1/models/<id> with the key and version headers only; reads the id and both limits', async () => {
    const { adapter, replay } = setup(['models-get', 'models-alias']);
    expect(await adapter.modelInfo('claude-test', signal)).toEqual({ id: 'claude-test', maxInputTokens: 1_000_000, maxOutputTokens: 16_000 });
    const call = replay.calls[0]!;
    expect([call.method, call.url, call.body]).toEqual(['GET', 'https://api.anthropic.com/v1/models/claude-test', null]);
    expect(call.headers).toMatchObject({ 'x-api-key': KEY, 'anthropic-version': ANTHROPIC_VERSION });
    expect(call.headers['anthropic-beta']).toBeUndefined();
    // An alias answers with its dated id; a limit the answer does not give is null.
    expect(await adapter.modelInfo('claude-test', signal)).toEqual({ id: 'claude-test-20261101', maxInputTokens: 150_000, maxOutputTokens: null });
  });

  it('keeps only positive whole limits and a short id', async () => {
    const odd = parseRecording({ ...fixture('models-get'), response: { status: 200, headers: { 'content-type': 'application/json' }, body: { id: 'x'.repeat(201), max_input_tokens: 1.5, max_tokens: -1 } } });
    const replay = createReplayFetch([odd]);
    const adapter = new AnthropicAdapter({ http: new HttpClient({ fetch: replay.fetch, userAgent: 'ua' }), preset: 'anthropic', baseUrl: ANTHROPIC_PRESET.baseUrl, key: KEY, reasoningEffort: null });
    expect(await adapter.modelInfo('claude-test', signal)).toEqual({ id: 'claude-test', maxInputTokens: null, maxOutputTokens: null });
  });

  it('maps 404 to the model text and 401 to the key text without retries; refuses a model id that is not one path segment', async () => {
    const { adapter, replay, sleeps } = setup(['models-404', 'models-401']);
    expect(((await errorOf(adapter.modelInfo('claude-test', signal))) as Error).message).toBe(ANTHROPIC_MODEL_TEXT);
    const auth = await errorOf(adapter.modelInfo('claude-test', signal));
    expect([auth instanceof AuthError, (auth as Error).message]).toEqual([true, AUTH_TEXT_401]);
    expect(sleeps).toEqual([]);
    const bad = await errorOf(adapter.modelInfo('../messages', signal));
    expect([bad instanceof RequestError, (bad as Error).message]).toEqual([true, 'The model id may only contain letters, digits, dots, hyphens and underscores.']);
    expect(replay.calls).toHaveLength(2);
  });
});

describe('AnthropicAdapter: requests', () => {
  it('builds the request: tools with input_schema, automatic caching, fallback; never sampling, tool_choice, thinking or stream', () => {
    const { body } = setup([]).adapter.buildBody(req());
    expect(body).toEqual({
      model: 'claude-test',
      max_tokens: 32768,
      system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'u' }] }],
      cache_control: { type: 'ephemeral' },
      tools: [
        { name: 'read_file', description: 'Read a file.', input_schema: TOOLS[0]!.parameters },
        { name: 'list_files', description: 'List files.', input_schema: TOOLS[1]!.parameters },
      ],
      fallbacks: 'default',
    });
  });

  it('maps effort to output_config; no fallback for Haiku models or a Custom gateway', () => {
    const effort = setup([], { reasoningEffort: 'high' }).adapter;
    expect(effort.buildBody(req()).body.output_config).toEqual({ effort: 'high' });
    const haiku = setup([]).adapter;
    expect('fallbacks' in haiku.buildBody(req(undefined, { model: 'claude-haiku-5-5' })).body).toBe(false);
    expect(haiku.headers('claude-haiku-5-5')['anthropic-beta']).toBeUndefined();
    const custom = setup([], { preset: 'custom', baseUrl: 'https://gateway.example.com' }).adapter;
    expect('fallbacks' in custom.buildBody(req()).body).toBe(false);
    expect(custom.headers('claude-test')['anthropic-beta']).toBeUndefined();
    expect(custom.url()).toBe('https://gateway.example.com/v1/messages');
  });

  it('replays turns verbatim, all results of a turn in one user message, results first, the nudge after them', async () => {
    const { adapter, replay } = setup(['two-calls', 'fallback-answer', 'end-text']);
    const messages: Msg[] = [{ role: 'user', text: 'Task' }];
    const t1 = await adapter.complete(req(messages));
    messages.push(t1.message, {
      role: 'tool',
      results: [
        { callId: 'toolu_t02', name: 'read_file', text: '# A', isError: false },
        { callId: 'toolu_t03', name: 'read_file', text: 'invalid arguments: path is required', isError: true },
      ],
    });
    messages.push({ role: 'user', text: 'nudge' });
    const t2 = await adapter.complete(req(messages));
    messages.push(t2.message, { role: 'tool', results: [{ callId: 'toolu_t05', name: 'list_files', text: 'inputs/a.md', isError: false }] });
    await adapter.complete(req(messages));

    const sent = replay.calls[2]!.body as Sent;
    expect(sent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(JSON.stringify(sent.messages[1]!.content)).toBe(JSON.stringify(recordedContent('two-calls')));
    // The fallback-answered turn goes back unchanged: fallback block in place, its thinking kept (S-U5 f, g).
    expect(JSON.stringify(sent.messages[3]!.content)).toBe(JSON.stringify(recordedContent('fallback-answer')));
    expect(sent.messages[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_t02', content: '# A' },
      { type: 'tool_result', tool_use_id: 'toolu_t03', content: 'invalid arguments: path is required', is_error: true },
      { type: 'text', text: 'nudge' },
    ]);
    // Fallback and beta stay on every request of the job.
    expect(replay.calls.every((c) => (c.body as { fallbacks?: string }).fallbacks === 'default' && c.headers['anthropic-beta'] === FALLBACK_BETA)).toBe(true);
  });

  it('keeps tool results first when a user text already opened the turn', () => {
    const { body } = setup([]).adapter.buildBody(
      req([
        { role: 'user', text: 'u' },
        { role: 'assistant', text: '', calls: [{ id: 'a', name: 'read_file', args: { path: 'x' } }], raw: null },
        { role: 'user', text: 'nudge' },
        { role: 'tool', results: [{ callId: 'a', name: 'read_file', text: 'r', isError: false }] },
      ]),
    );
    expect(types((body as unknown as Sent).messages[2]!.content)).toEqual(['tool_result', 'text']);
  });

  it('rebuilds a turn without stored blocks and never sends an empty assistant turn or an unknown block type', () => {
    const { body } = setup([]).adapter.buildBody(
      req([
        { role: 'user', text: 'u' },
        { role: 'assistant', text: 'ok', calls: [{ id: 'toolu_x', name: 'list_files', args: { dir: 'inputs' } }], raw: null },
        { role: 'tool', results: [{ callId: 'toolu_x', name: 'list_files', text: 'a', isError: false }] },
        { role: 'assistant', text: '', calls: [], raw: { content: [{ type: 'server_tool_use', id: 's' }] } },
        { role: 'user', text: 'nudge' },
      ]),
    );
    const sent = (body as unknown as Sent).messages;
    expect(sent[1]!.content).toEqual([
      { type: 'text', text: 'ok' },
      { type: 'tool_use', id: 'toolu_x', name: 'list_files', input: { dir: 'inputs' } },
    ]);
    expect(sent[3]!.content).toEqual([{ type: 'text', text: '(no answer)' }]);
  });

  it('checks the model id and the base URL', () => {
    expect(() => setup([]).adapter.buildBody(req(undefined, { model: '../v1/files' }))).toThrow(RequestError);
    expect(() => setup([], { baseUrl: 'http://api.example.com' })).toThrow();
  });
});

describe('AnthropicAdapter: thinking blocks after a history edit', () => {
  const t = (id: string, sig: string): AssistantMsg => ({
    role: 'assistant',
    text: '',
    calls: [{ id, name: 'read_file', args: { path: 'x' } }],
    raw: { content: [{ type: 'thinking', thinking: '', signature: sig }, { type: 'tool_use', id, name: 'read_file', input: { path: 'x' } }] },
  });
  const res = (id: string): Msg => ({ role: 'tool', results: [{ callId: id, name: 'read_file', text: 'r', isError: false }] });
  const history = (): Msg[] => [{ role: 'user', text: 'Task' }, t('a', 's1'), res('a'), t('b', 's2'), res('b'), t('c', 's3'), res('c')];

  it('after an elision drops every thinking block after the first changed message, the newest included', () => {
    const { adapter } = setup([]);
    // Neutral 4 = the elided result of call b: the turns after it (c) lose thinking; a and b keep it.
    const sent = (adapter.buildBody(req(history(), { firstChangedIndex: 4 })).body as unknown as Sent).messages;
    expect(sent.filter((m) => m.role === 'assistant').map((m) => types(m.content))).toEqual([
      ['thinking', 'tool_use'],
      ['thinking', 'tool_use'],
      ['tool_use'],
    ]);
    // Changed at neutral 2: b and c (the newest) both lose it; never one in between.
    const earlier = (adapter.buildBody(req(history(), { firstChangedIndex: 2 })).body as unknown as Sent).messages;
    expect(earlier.filter((m) => m.role === 'assistant').map((m) => types(m.content))).toEqual([['thinking', 'tool_use'], ['tool_use'], ['tool_use']]);
    // No edit: everything verbatim.
    const none = (adapter.buildBody(req(history())).body as unknown as Sent).messages;
    expect(none.filter((m) => m.role === 'assistant').every((m) => m.content[0]!.type === 'thinking')).toBe(true);
  });

  it('on the signature 400 strips from the named message once, retries, and keeps that floor for the job', async () => {
    const { adapter, replay } = setup(['signature-400', 'end-text', 'end-text']);
    const r = await adapter.complete(req(history()));
    expect(r.stop).toBe('end');
    const thinkingTurns = (n: number): number =>
      (replay.calls[n]!.body as Sent).messages.filter((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'thinking')).length;
    expect([thinkingTurns(0), thinkingTurns(1)]).toEqual([3, 0]); // wire 1 = the first assistant turn: all three stripped
    await adapter.complete(req([...history(), r.message, { role: 'user', text: 'nudge' }]));
    // The floor holds for the job: no new 400, and every turn after it (the new one too) goes without thinking.
    expect([thinkingTurns(2), replay.calls.length]).toEqual([0, 3]);
  });

  it('fails with a fixed text when the retry is refused too', async () => {
    const { adapter, replay } = setup(['signature-400', 'signature-400']);
    const e = await errorOf(adapter.complete(req(history())));
    expect(e).toBeInstanceOf(ThinkingBindingError);
    expect((e as Error).message).toBe(BINDING_TEXT);
    expect(replay.calls.length).toBe(2);
  });
});
