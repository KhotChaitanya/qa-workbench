import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyGeminiError,
  GEMINI_AUTH_TEXT,
  GEMINI_DAILY_TEXT,
  GEMINI_LEAKED_TEXT,
  GEMINI_MODEL_TEXT,
  GEMINI_PRESET,
  GENERATED_ID_PREFIX,
  GeminiAdapter,
  SIGNATURE_TEXT,
  type GeminiConfig,
} from './gemini';
import { CONTEXT_TEXT, HttpClient } from './http';
import { createReplayFetch, parseRecording, type Recording } from './recording';
import { AuthError, QuotaError, RequestError, TransientError, type CompleteRequest, type Msg, type ToolSpec } from './types';

const KEY = 'AIzaTestKey0123456789abcdefghijkl';
const FIXTURES = join(__dirname, '__fixtures__', 'gemini');
const fixture = (n: string): Recording => parseRecording(JSON.parse(readFileSync(join(FIXTURES, `${n}.json`), 'utf8')));

const TOOLS: ToolSpec[] = [
  { name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'list_files', description: 'List files.', parameters: { type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] } },
];

function setup(names: string[], over: Partial<GeminiConfig> = {}) {
  const replay = createReplayFetch(names.map(fixture));
  const sleeps: number[] = [];
  const http = new HttpClient({ fetch: replay.fetch, userAgent: 'ua', random: () => 0.5, sleep: async (ms) => void sleeps.push(ms) });
  const adapter = new GeminiAdapter({ http, baseUrl: GEMINI_PRESET.baseUrl, key: KEY, reasoningEffort: null, ...over });
  return { adapter, replay, sleeps };
}

const req = (messages: Msg[] = [{ role: 'user', text: 'u' }]): CompleteRequest => ({
  model: 'gemini-test',
  system: 'sys',
  messages,
  tools: TOOLS,
  maxOutputTokens: 32768,
  signal: new AbortController().signal,
  firstChangedIndex: null,
});

describe('GeminiAdapter: answers', () => {
  it('maps a signed call, usage (prompt incl. cache; thoughts in output) and the model version; key in the header only', async () => {
    const { adapter, replay } = setup(['tool-call-signed']);
    const r = await adapter.complete(req());
    expect(r.stop).toBe('tools');
    expect(r.message.calls).toEqual([{ id: 'fc-1', name: 'read_file', args: { path: 'inputs/notes.md' } }]);
    expect(r.usage).toEqual({ input: 904, cachedInput: 4096, cacheWrite: 0, output: 200 });
    expect(r.answeredBy).toEqual({ model: 'gemini-test-001', fallbackFrom: null });
    expect(replay.calls[0]!.headers['x-goog-api-key']).toBe(KEY);
    expect(replay.calls[0]!.url).not.toContain(KEY);
  });

  it('keeps thought text out of the answer text and the parts verbatim in raw', async () => {
    const r = await setup(['parallel-signed']).adapter.complete(req());
    expect(r.message.text).toBe('');
    expect(r.message.calls.map((c) => c.id)).toEqual(['fc-2', 'fc-3']);
    expect(r.message.raw).toEqual({ parts: fixture('parallel-signed').response.body && (fixture('parallel-signed').response.body as { candidates: { content: { parts: unknown[] } }[] }).candidates[0]!.content.parts });
  });

  it('generates ids for calls without one and never sends them back', async () => {
    const r = await setup(['call-without-id']).adapter.complete(req());
    const id = r.message.calls[0]!.id;
    expect(id.startsWith(GENERATED_ID_PREFIX)).toBe(true);
    const body = setup([]).adapter.buildBody(req([{ role: 'user', text: 'u' }, r.message, { role: 'tool', results: [{ callId: id, name: 'list_files', text: 'inputs/a.md', isError: false }] }]));
    const contents = body.contents as { role: string; parts: Record<string, Record<string, unknown>>[] }[];
    expect(contents[1]!.parts[0]!.functionCall).toEqual({ name: 'list_files', args: { dir: 'inputs' } });
    expect(contents[2]!.parts[0]!.functionResponse).toEqual({ name: 'list_files', response: { result: 'inputs/a.md' } });
  });

  it('rebuilds a turn without stored parts, leaving generated ids out', () => {
    const body = setup([]).adapter.buildBody(
      req([
        { role: 'user', text: 'u' },
        { role: 'assistant', text: 'ok', calls: [{ id: `${GENERATED_ID_PREFIX}9`, name: 'list_files', args: { dir: 'inputs' } }, { id: 'fc-7', name: 'read_file', args: { path: 'x' } }], raw: null },
      ]),
    );
    expect((body.contents as { parts: unknown[] }[])[1]!.parts).toEqual([
      { text: 'ok' },
      { functionCall: { name: 'list_files', args: { dir: 'inputs' } } },
      { functionCall: { name: 'read_file', args: { path: 'x' }, id: 'fc-7' } },
    ]);
  });

  it('maps end, max tokens, safety, malformed, blocked prompt, missing usage and a missing signature', async () => {
    const { adapter } = setup(['end-text', 'max-tokens', 'safety', 'malformed-call', 'prompt-blocked', 'no-usage', 'missing-signature']);
    const end = await adapter.complete(req());
    expect([end.stop, end.message.text]).toEqual(['end', 'Done. All written.']);
    expect((await adapter.complete(req())).stop).toBe('length');
    expect((await adapter.complete(req())).stop).toBe('filtered');
    expect((await adapter.complete(req())).stop).toBe('malformed');
    const blocked = await adapter.complete(req());
    expect([blocked.stop, blocked.usage.input]).toEqual(['filtered', 800]);
    const noUsage = await adapter.complete(req());
    expect(noUsage.usageEstimated).toBe(true);
    await expect(adapter.complete(req())).rejects.toThrow(SIGNATURE_TEXT);
  });

  it('fails on an unknown finish reason and on an answer without candidates', () => {
    const { adapter } = setup([]);
    expect(() => adapter.parse({ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'LANGUAGE' }] }, 'm', 1)).toThrow('reason "LANGUAGE"');
    expect(() => adapter.parse({}, 'm', 1)).toThrow('without a candidate');
    const bad = adapter.parse({ candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: 'x' } }] }, finishReason: 'STOP' }] }, 'm', 1);
    expect([bad.stop, bad.message.calls[0]!.argsError]).toEqual(['malformed', 'the arguments are not a JSON object']);
  });
});

describe('GeminiAdapter: errors', () => {
  it('maps API_KEY_INVALID (HTTP 400) to auth before the status, and a leaked key', async () => {
    const { adapter } = setup(['400-api-key-invalid', '403-leaked']);
    const e = await adapter.complete(req()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AuthError);
    expect((e as Error).message).toBe(GEMINI_AUTH_TEXT);
    expect(await adapter.complete(req()).catch((x: unknown) => (x as Error).message)).toBe(GEMINI_LEAKED_TEXT);
  });

  it('retries a per-minute 429 after RetryInfo, and parks on a per-day quota', async () => {
    const { adapter, sleeps } = setup(['429-per-minute', 'end-text', '429-per-day']);
    expect((await adapter.complete(req())).stop).toBe('end');
    expect(sleeps).toEqual([26_000]);
    const day = (await adapter.complete(req()).catch((x: unknown) => x)) as QuotaError;
    expect([day.message, day.retryable]).toEqual([GEMINI_DAILY_TEXT, false]);
  });

  it('a rate-limit text that quotes the key is shown without it (UA-08b finding)', () => {
    const body = { error: { code: 429, message: `Quota exceeded for quota metric of key ${KEY}`, status: 'RESOURCE_EXHAUSTED' } };
    const e = classifyGeminiError({ status: 429, headers: new Headers(), body, secret: KEY, host: 'generativelanguage.googleapis.com', now: 0 }) as QuotaError;
    expect(e).toBeInstanceOf(QuotaError);
    expect(e.message).toBe('Google is rate-limiting requests (HTTP 429): Quota exceeded for quota metric of key ***');
  });

  it('maps 404 model, context length and 503', async () => {
    const { adapter } = setup(['404-model', '400-context', '503', '503', '503', '503', '503']);
    expect(await adapter.complete(req()).catch((x: unknown) => (x as Error).message)).toBe(GEMINI_MODEL_TEXT);
    const ctx = (await adapter.complete(req()).catch((x: unknown) => x)) as RequestError;
    expect([ctx.message, ctx.reason]).toEqual([CONTEXT_TEXT, 'context']);
    await expect(adapter.complete(req())).rejects.toBeInstanceOf(TransientError);
  });
});

describe('GeminiAdapter: requests', () => {
  it('builds the request: system instruction, tools with parametersJsonSchema, AUTO mode, output limit', () => {
    expect(setup([]).adapter.buildBody(req())).toEqual({
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'u' }] }],
      generationConfig: { maxOutputTokens: 32768 },
      tools: [
        {
          functionDeclarations: [
            { name: 'read_file', description: 'Read a file.', parametersJsonSchema: TOOLS[0]!.parameters },
            { name: 'list_files', description: 'List files.', parametersJsonSchema: TOOLS[1]!.parameters },
          ],
        },
      ],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    });
  });

  it('maps effort to thinkingLevel and omits it for the provider default', () => {
    expect(setup([], { reasoningEffort: 'medium' }).adapter.buildBody(req()).generationConfig).toEqual({ maxOutputTokens: 32768, thinkingConfig: { thinkingLevel: 'MEDIUM' } });
    expect('tools' in setup([]).adapter.buildBody({ ...req(), tools: [] })).toBe(false);
  });

  it('replays a signed multi-turn exchange with byte-identical parts, results by id, and the nudge in the same user turn', async () => {
    const { adapter, replay } = setup(['parallel-signed', 'tool-call-signed', 'end-text']);
    const messages: Msg[] = [{ role: 'user', text: 'Task' }];
    const t1 = await adapter.complete(req(messages));
    messages.push(t1.message, {
      role: 'tool',
      results: [
        { callId: 'fc-2', name: 'read_file', text: '# A', isError: false },
        { callId: 'fc-3', name: 'read_file', text: 'inputs/b.md does not exist.', isError: true },
      ],
    });
    messages.push({ role: 'user', text: 'nudge' });
    const t2 = await adapter.complete(req(messages));
    messages.push(t2.message, { role: 'tool', results: [{ callId: 'fc-1', name: 'read_file', text: 'notes', isError: false }] });
    await adapter.complete(req(messages));

    const sent = replay.calls[2]!.body as { contents: { role: string; parts: unknown[] }[] };
    expect(sent.contents.map((c) => c.role)).toEqual(['user', 'model', 'user', 'model', 'user']);
    const recorded = (n: string) => (fixture(n).response.body as { candidates: { content: { parts: unknown[] } }[] }).candidates[0]!.content.parts;
    expect(JSON.stringify(sent.contents[1]!.parts)).toBe(JSON.stringify(recorded('parallel-signed')));
    expect(JSON.stringify(sent.contents[3]!.parts)).toBe(JSON.stringify(recorded('tool-call-signed')));
    expect(sent.contents[2]!.parts).toEqual([
      { functionResponse: { name: 'read_file', id: 'fc-2', response: { result: '# A' } } },
      { functionResponse: { name: 'read_file', id: 'fc-3', response: { error: 'inputs/b.md does not exist.' } } },
      { text: 'nudge' },
    ]);
  });

  it('puts a checked model id in the URL path and accepts a "models/" prefix', () => {
    const { adapter } = setup([]);
    expect(adapter.url('models/gemini-3.8-flash')).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
    expect(() => adapter.url('../../v1/files')).toThrow(RequestError);
  });
});
