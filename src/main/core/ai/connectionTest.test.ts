// UA-11: Test connection on replayed provider answers (hand-written fixtures; no network, no real key):
// the pass rule, a plain text per failure, one attempt, the Anthropic model lookup and fallback rule, the
// result bound to the key it ran with, and no piece of the key in anything the service returns or stores.
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SchemaVersionGate } from '../schemaVersionGate';
import { SecretStore, type SecretCrypto } from '../secrets/secretStore';
import { AI_PROFILES_FILE, AiProfiles, KEY_CHANGED_TEXT, SerialQueue, TEST_STALE_TEXT, type ApiProfile, type SaveInput } from './aiProfiles';
import { AiStatus } from './aiStatus';
import { AiUsageLedger } from './aiUsage';
import type { ClaudeStatusView } from './claudeStatus';
import { ConnectionTest, errorSteps, judgePing, PING_SYSTEM, PING_TOOL, PING_USER, type ConnectionTestOptions, type TestRun } from './connectionTest';
import { ANTHROPIC_MODEL_TEXT, ANTHROPIC_VERSION, FALLBACK_BETA } from './engine/anthropic';
import { AUTH_TEXT_401, BILLING_TEXT, REDIRECT_TEXT, type FetchLike } from './engine/http';
import { MODEL_NOT_FOUND_TEXT, RESPONSES_ONLY_TEXT } from './engine/openaiChat';
import { createReplayFetch, parseRecording, type Recording } from './engine/recording';
import { checkToolSpec } from './engine/toolSchema';
import { TransientError, type CompleteResult } from './engine/types';
import { makeAdapter } from './engineWiring';
import type { ApiSnapshot } from './profileSnapshot';

const KEY = 'sk-conn-TEST-0123456789abcdefXYZ';
const KEY2 = 'sk-conn-NEXT-fedcba9876543210QRS';
const T0 = new Date('2026-12-29T10:00:00Z');
const OPENAI = 'https://api.openai.com';
const LOCAL = 'http://localhost:11434';

const fixture = (kind: string, name: string): Recording => parseRecording(JSON.parse(readFileSync(path.join(__dirname, 'engine/__fixtures__', kind, `${name}.json`), 'utf8')));
const at = (r: Recording, url: string): Recording => ({ ...r, request: { ...r.request, url } });
const inline = (method: 'GET' | 'POST', url: string, status: number, body: unknown, contentType = 'application/json'): Recording => ({
  schema: 1,
  label: 'inline (test)',
  recordedAt: T0.toISOString(),
  model: 'test',
  request: { method, url, headers: {}, body: null },
  response: { status, headers: { 'content-type': contentType }, body },
});

/** The first 8-character piece of either test key found in the text (the scrubber's unit), or null. */
function keyPiece(text: string): string | null {
  for (const k of [KEY, KEY2]) for (let i = 0; i + 8 <= k.length; i++) if (text.includes(k.slice(i, i + 8))) return k.slice(i, i + 8);
  return null;
}

let tmp: string;
let userData: string;
let profiles: AiProfiles;
let secrets: SecretStore;
let usage: AiUsageLedger;
let aiStatus: AiStatus;
let claudeView: ClaudeStatusView;
let claudeCalls: boolean[];
let undecryptable: Set<string>;

function claudeCard(over: Partial<ClaudeStatusView> = {}): ClaudeStatusView {
  return {
    checkedAt: T0.toISOString(),
    binary: { path: '/opt/claude/bin/claude', source: 'install' },
    binaryProblem: null,
    version: '2.1.348',
    versionState: 'ok',
    auth: 'signed-in',
    authMethod: 'claude.ai',
    personal: { exists: false, exclusionVerified: true, accepted: false },
    available: true,
    blockers: [],
    warnings: [],
    min: '2.1.348',
    maxTested: '2.1.348',
    ...over,
  };
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-ctest-')));
  userData = path.join(tmp, 'ud');
  await fs.mkdir(userData);
  const store = new FileStore(userData, { gate: new SchemaVersionGate() });
  undecryptable = new Set();
  const crypto: SecretCrypto = {
    isAvailable: async () => true,
    encrypt: async (plain) => Buffer.from(`x:${plain}`, 'utf8'),
    decrypt: async (blob) => {
      const value = blob.toString('utf8').slice(2);
      if (undecryptable.has(value)) throw new Error('cannot decrypt');
      return { value, shouldReEncrypt: false };
    },
  };
  secrets = new SecretStore(path.join(userData, 'secrets'), crypto);
  const queue = new SerialQueue();
  let n = 0;
  profiles = new AiProfiles(store, secrets, queue, { now: () => T0, randomId: () => `p${(++n).toString(16).padStart(8, '0')}` });
  usage = new AiUsageLedger(store, queue, { now: () => T0 });
  claudeView = claudeCard();
  claudeCalls = [];
  const claude = {
    status: async (refresh = false) => {
      claudeCalls.push(refresh);
      return claudeView;
    },
  };
  aiStatus = new AiStatus(profiles, secrets, claude, usage, { now: () => T0 });
  await profiles.ensure();
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

/** Saves an API profile (key stored unless null; data sharing accepted unless told not to); returns its id. */
async function profile(input: SaveInput, o: { key?: string | null; accept?: boolean } = {}): Promise<string> {
  const saved = await profiles.save(input);
  if (!saved.ok || saved.view.state !== 'ok') throw new Error(JSON.stringify(saved));
  const v = saved.view.profiles[saved.view.profiles.length - 1]!;
  const key = o.key === undefined ? KEY : o.key;
  if (key !== null) {
    const r = await profiles.setKey(v.profile.id, key);
    if (!r.ok) throw new Error(r.errors.join(' '));
  }
  if (o.accept !== false) await profiles.acceptPrivacy(v.profile.id, v.origin ?? undefined);
  return v.profile.id;
}

async function stored(id: string): Promise<ApiProfile> {
  const read = await profiles.read();
  if (!read.ok) throw new Error(read.problem);
  return read.file.profiles.find((p) => p.id === id) as ApiProfile;
}

function tester(recordings: Recording[], over: Partial<ConnectionTestOptions> & { wrapFetch?: (f: FetchLike) => FetchLike } = {}) {
  const replay = createReplayFetch(recordings);
  const keys: (string | null)[] = [];
  const snaps: ApiSnapshot[] = [];
  const factory: typeof makeAdapter = (snap, http) => {
    snaps.push(snap);
    const inner = makeAdapter(snap, http);
    return {
      adapter: inner.adapter,
      setKey: (k) => {
        keys.push(k);
        inner.setKey(k);
      },
    };
  };
  let tick = 0;
  const fetch: FetchLike = (url, init) => replay.fetch(url, init);
  const t = new ConnectionTest({
    profiles,
    secrets,
    usage,
    claude: { status: async (refresh = false) => (claudeCalls.push(refresh), claudeView) },
    fetch: over.wrapFetch ? over.wrapFetch(fetch) : fetch,
    userAgent: 'QA-Workbench/9.9.9',
    // 1.3 s from the start of the request to its end.
    now: () => T0.getTime() + 1300 * tick++,
    adapterFactory: factory,
    ...over,
  });
  return { t, replay, keys, snaps };
}

/** Runs the test; nothing it returns holds a piece of the key. */
async function run(t: ConnectionTest, id: string): Promise<TestRun> {
  const r = await t.run(id);
  expect(keyPiece(JSON.stringify(r)), 'no piece of the key in the result').toBeNull();
  const file = await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8');
  expect(keyPiece(file), 'no piece of the key in ai-profiles.json').toBeNull();
  return r;
}

function report(r: TestRun) {
  if (!r.ok) throw new Error(r.errors.join(' '));
  return r.report;
}

const OPENAI_CHAT: SaveInput = { kind: 'openai-chat', name: 'OpenAI', preset: 'openai', model: 'gpt-test' };
const ANTHROPIC: SaveInput = { kind: 'anthropic', name: 'Claude API', preset: 'anthropic', model: 'claude-test' };
const OLLAMA: SaveInput = { kind: 'openai-chat', name: 'Local', preset: 'ollama', model: 'llama3' };

describe('Test connection: a passing ping per provider type (§3.8)', () => {
  it('Chat Completions: the job request shape with the ping, the key in the header only and cleared after; a dated model id passes', async () => {
    const id = await profile({ ...OPENAI_CHAT, reasoningEffort: 'low' });
    const { t, replay, keys, snaps } = tester([fixture('openai-chat', 'ping-ok')]);
    const r = await run(t, id);
    expect(r).toMatchObject({ ok: true, notSaved: null });
    expect(report(r)).toEqual({
      passed: true,
      message: 'Connection works: api.openai.com accepted the key and gpt-test-2026-12-01 called the test tool (1.3 s).',
      steps: { reachable: 'ok', authenticated: 'ok', modelFound: 'ok', toolCalling: 'ok' },
      answeredBy: 'gpt-test-2026-12-01',
      modelLimits: null,
      durationMs: 1300,
    });
    const p = await stored(id);
    expect(replay.calls).toHaveLength(1);
    const sent = replay.calls[0]!;
    expect([sent.method, sent.url, sent.headers.authorization, sent.headers['user-agent']]).toEqual(['POST', `${OPENAI}/v1/chat/completions`, `Bearer ${KEY}`, 'QA-Workbench/9.9.9']);
    expect(sent.body).toEqual({
      model: 'gpt-test',
      messages: [
        { role: 'system', content: PING_SYSTEM },
        { role: 'user', content: PING_USER },
      ],
      max_completion_tokens: p.maxOutputTokens,
      tools: [{ type: 'function', function: { name: 'ping', description: PING_TOOL.description, parameters: PING_TOOL.parameters } }],
      reasoning_effort: 'low',
    });
    expect(keyPiece(`${sent.url} ${JSON.stringify(sent.body)}`)).toBeNull();
    expect(keys).toEqual([KEY, null]);
    expect(snaps[0]!.requestTimeoutS).toBe(120);
    // Recorded for exactly this origin and model; the status no longer asks for a test; usage counted.
    expect(p.lastTest).toEqual({ at: T0.toISOString(), ok: true, message: report(r).message, origin: OPENAI, model: 'gpt-test' });
    await profiles.activate(id);
    expect(await aiStatus.status()).toMatchObject({ ready: true, blockers: [] });
    expect((await usage.capCheck(id, undefined)).used).toBe(75);
  });

  it('Responses: passes on "OK" with the stateless fields of a job', async () => {
    const id = await profile({ kind: 'openai-responses', name: 'Responses', preset: 'openai-responses', model: 'gpt-test' });
    const { t, replay } = tester([fixture('openai-responses', 'ping-ok')]);
    expect(report(await run(t, id))).toMatchObject({ passed: true, answeredBy: 'gpt-test-2026-12-01' });
    expect(replay.calls[0]!.body).toMatchObject({
      model: 'gpt-test',
      instructions: PING_SYSTEM,
      input: [{ type: 'message', role: 'user', content: PING_USER }],
      tools: [{ type: 'function', name: 'ping', strict: false }],
      store: false,
    });
  });

  it("Gemini: passes on ' ok '; the provider's own model version is only reported", async () => {
    const id = await profile({ kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' });
    const { t, replay } = tester([fixture('gemini', 'ping-ok')]);
    const r = report(await run(t, id));
    expect(r).toMatchObject({ passed: true, answeredBy: 'gemini-test-001' });
    expect(r.message).toBe('Connection works: generativelanguage.googleapis.com accepted the key and gemini-test-001 called the test tool (1.3 s).');
    expect(replay.calls[0]!.headers['x-goog-api-key']).toBe(KEY);
    expect(replay.calls[0]!.body).toMatchObject({ tools: [{ functionDeclarations: [{ name: 'ping' }] }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } });
  });

  it('a keyless local server: no key header, "answered" instead of "accepted the key"', async () => {
    const id = await profile(OLLAMA, { key: null });
    const { t, replay, keys } = tester([at(fixture('openai-chat', 'ping-ok'), `${LOCAL}/v1/chat/completions`)]);
    const r = report(await run(t, id));
    expect(r.message).toMatch(/^Connection works: localhost:11434 answered and gpt-test-2026-12-01 called the test tool/);
    expect(replay.calls[0]!.headers.authorization).toBeUndefined();
    expect(keys).toEqual([null, null]);
    expect((await stored(id)).lastTest).toMatchObject({ ok: true, origin: LOCAL, model: 'llama3' });
  });

  it("runs before data sharing is accepted (the ping holds no data); the status still asks for the acceptance", async () => {
    const id = await profile({ kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' }, { accept: false });
    const { t } = tester([fixture('gemini', 'ping-ok')]);
    expect(report(await run(t, id)).passed).toBe(true);
    expect((await stored(id)).lastTest).toMatchObject({ ok: true });
    expect((await profiles.activate(id)).ok).toBe(false);
    await profiles.acceptPrivacy(id, 'https://generativelanguage.googleapis.com');
    await profiles.activate(id);
    expect(await aiStatus.status()).toMatchObject({ ready: true, blockers: [] });
  });

  it('a shorter profile timeout is kept; a longer one is cut to 120 s', async () => {
    const id = await profile({ ...OPENAI_CHAT, requestTimeoutS: 60 });
    const { t, snaps } = tester([fixture('openai-chat', 'ping-ok')]);
    await run(t, id);
    expect(snaps[0]!.requestTimeoutS).toBe(60);
  });
});

describe('Test connection: Anthropic preset (§3.4d, G3r m3)', () => {
  it("reads the model's limits first, lowers a larger output setting, and sends the ping with the job's fallback field", async () => {
    const id = await profile(ANTHROPIC);
    expect((await stored(id)).maxOutputTokens).toBe(32_768);
    const { t, replay } = tester([fixture('anthropic', 'models-get'), fixture('anthropic', 'ping-ok')]);
    const r = report(await run(t, id));
    expect(r).toMatchObject({ passed: true, answeredBy: 'claude-test', modelLimits: { maxInputTokens: 1_000_000, maxOutputTokens: 16_000 } });
    expect(r.message).toBe(
      "Connection works: api.anthropic.com accepted the key and claude-test called the test tool (1.3 s). The model takes up to 1,000,000 input and 16,000 output tokens. This profile's output limit is lowered to 16,000 tokens, the model's maximum.",
    );
    const [get, post] = replay.calls;
    expect([get!.method, get!.url, get!.headers['x-api-key'], get!.headers['anthropic-version'], get!.headers['anthropic-beta'], get!.body]).toEqual([
      'GET', 'https://api.anthropic.com/v1/models/claude-test', KEY, ANTHROPIC_VERSION, undefined, null,
    ]);
    expect([post!.url, post!.headers['anthropic-beta']]).toEqual(['https://api.anthropic.com/v1/messages', FALLBACK_BETA]);
    expect(post!.body).toMatchObject({ model: 'claude-test', max_tokens: 16_000, system: PING_SYSTEM, fallbacks: 'default', tools: [{ name: 'ping', input_schema: PING_TOOL.parameters }] });
    expect((await stored(id)).maxOutputTokens).toBe(16_000);
  });

  it("an alias: the model's own id may answer; a context setting above the model's input limit is pointed out", async () => {
    const id = await profile(ANTHROPIC);
    const { t } = tester([fixture('anthropic', 'models-alias'), fixture('anthropic', 'ping-alias')]);
    const r = report(await run(t, id));
    expect(r).toMatchObject({ passed: true, answeredBy: 'claude-test-20261101', modelLimits: { maxInputTokens: 150_000, maxOutputTokens: null } });
    expect(r.message).toMatch(
      / The model takes up to 150,000 input tokens\. The profile's context setting \(200,000 tokens\) is larger than the model's input limit; lower it in Settings\.$/,
    );
    expect((await stored(id)).maxOutputTokens).toBe(32_768);
  });

  it('fails when a fallback model answered the ping: it shows nothing about the profile model', async () => {
    const id = await profile(ANTHROPIC);
    const { t } = tester([fixture('anthropic', 'models-get'), fixture('anthropic', 'ping-fallback')]);
    const r = report(await run(t, id));
    expect(r).toMatchObject({ passed: false, answeredBy: 'claude-fallback-test', steps: { reachable: 'ok', authenticated: 'ok', modelFound: 'ok', toolCalling: 'unknown' } });
    expect(r.message).toMatch(/^The test was answered by claude-fallback-test, not by claude-test \(the provider's refusal fallback\), so it does not show that claude-test works\. Test again\./);
    expect((await stored(id)).lastTest).toMatchObject({ ok: false });
    await profiles.activate(id);
    expect((await aiStatus.status()).blockers).toEqual([`The last connection test of "Claude API" failed: ${r.message} Fix it and test again.`]);
  });

  it('a model the key cannot use, or a refused key, stops at the lookup: no ping is sent', async () => {
    const id = await profile(ANTHROPIC);
    let x = tester([fixture('anthropic', 'models-404')]);
    expect(report(await run(x.t, id))).toMatchObject({ passed: false, message: ANTHROPIC_MODEL_TEXT, steps: { reachable: 'ok', authenticated: 'ok', modelFound: 'failed', toolCalling: 'unknown' }, modelLimits: null });
    expect(x.replay.calls).toHaveLength(1);
    x = tester([fixture('anthropic', 'models-401')]);
    expect(report(await run(x.t, id))).toMatchObject({ passed: false, message: AUTH_TEXT_401, steps: { reachable: 'ok', authenticated: 'failed', modelFound: 'unknown', toolCalling: 'unknown' } });
    expect(x.replay.calls).toHaveLength(1);
  });

  it('a custom Anthropic gateway: no model lookup and no fallback field (G3r m2)', async () => {
    const id = await profile({ kind: 'anthropic', name: 'Gateway', preset: 'custom', baseUrl: 'https://gw.example.com', model: 'claude-test' });
    const { t, replay } = tester([at(fixture('anthropic', 'ping-ok'), 'https://gw.example.com/v1/messages')]);
    expect(report(await run(t, id))).toMatchObject({ passed: true, modelLimits: null });
    expect(replay.calls.map((c) => c.method)).toEqual(['POST']);
    expect(replay.calls[0]!.headers['anthropic-beta']).toBeUndefined();
    expect(replay.calls[0]!.body).not.toHaveProperty('fallbacks');
  });
});

describe('Test connection: plain texts for every failure (§3.8, §3.2)', () => {
  const chatCase = async (rec: Recording) => {
    const id = await profile(OPENAI_CHAT);
    const x = tester([rec]);
    const r = report(await run(x.t, id));
    expect(x.replay.remaining()).toBe(0);
    return { r, id, x };
  };

  it('answers that do not pass: text instead of a call, another tool, a wrong value, cut off, filtered, malformed, two calls', async () => {
    const toolFailed = { reachable: 'ok', authenticated: 'ok', modelFound: 'ok', toolCalling: 'failed' };
    expect((await chatCase(fixture('openai-chat', 'end-text'))).r).toMatchObject({
      passed: false,
      steps: toolFailed,
      message: 'The model answered with text instead of calling the tool. QA Workbench needs a model that supports tool calling (function calling).',
    });
    expect((await chatCase(fixture('openai-chat', 'ping-other-tool'))).r.message).toBe('The model called "read_file" instead of ping.');
    expect((await chatCase(fixture('openai-chat', 'ping-wrong-value'))).r.message).toBe('The model called ping with "pong" instead of "ok".');
    const cut = await chatCase(fixture('openai-chat', 'length'));
    expect(cut.r.message).toBe(`The answer was cut off at the output limit (${(await stored(cut.id)).maxOutputTokens} tokens) before the tool call. Raise the output limit or lower the reasoning effort.`);
    expect((await chatCase(fixture('openai-chat', 'content-filter'))).r.message).toBe("The provider's safety filter blocked the test answer. Test again; if it repeats, choose another model.");
    expect((await chatCase(fixture('openai-chat', 'parallel-bad-json'))).r.message).toMatch(/^The model sent a tool call that cannot be used \(arguments are not valid JSON .*\)\. It may not handle tool calling reliably\.$/);
    const gid = await profile({ kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' });
    const g = tester([fixture('gemini', 'parallel-signed')]);
    expect(report(await run(g.t, gid))).toMatchObject({ passed: false, steps: toolFailed, message: 'The model made 2 tool calls instead of calling ping once.' });
  });

  it('provider errors: refused key, unknown model, a model that needs the Responses type, billing; each recorded as a failed test', async () => {
    let c = await chatCase(fixture('openai-chat', '401'));
    expect(c.r).toMatchObject({ passed: false, message: AUTH_TEXT_401, steps: { reachable: 'ok', authenticated: 'failed', modelFound: 'unknown', toolCalling: 'unknown' } });
    expect((await stored(c.id)).lastTest).toMatchObject({ ok: false, message: AUTH_TEXT_401, origin: OPENAI, model: 'gpt-test' });
    c = await chatCase(fixture('openai-chat', '404-model'));
    expect(c.r).toMatchObject({ message: MODEL_NOT_FOUND_TEXT, steps: { reachable: 'ok', authenticated: 'ok', modelFound: 'failed', toolCalling: 'unknown' } });
    c = await chatCase(fixture('openai-chat', '400-responses-only'));
    expect(c.r).toMatchObject({ message: RESPONSES_ONLY_TEXT, steps: { reachable: 'ok', authenticated: 'ok', modelFound: 'ok', toolCalling: 'failed' } });
    c = await chatCase(fixture('openai-chat', '429-insufficient-quota'));
    expect(c.r).toMatchObject({ message: BILLING_TEXT, steps: { reachable: 'ok', authenticated: 'ok', modelFound: 'unknown', toolCalling: 'unknown' } });
  });

  it('one attempt, no retry waits: a rate limit and a server error are reported at once; the rate limit is the last quota event', async () => {
    let c = await chatCase(fixture('openai-chat', '429-rate'));
    expect(c.r).toMatchObject({ passed: false, steps: { reachable: 'ok', authenticated: 'unknown', modelFound: 'unknown', toolCalling: 'unknown' } });
    expect(c.r.message).toBe('The provider is rate-limiting requests (HTTP 429): Rate limit reached for requests');
    expect(await usage.lastQuota(c.id)).toEqual({ at: T0.toISOString(), resetsAt: null });
    c = await chatCase(fixture('openai-chat', '500'));
    expect(c.r).toMatchObject({ steps: { reachable: 'ok', authenticated: 'unknown', modelFound: 'unknown', toolCalling: 'unknown' } });
    expect(c.r.message).toBe('api.openai.com answered HTTP 500: The server had an error while processing your request. Sorry about that! The provider has a problem; test again later.');
  });

  it('a wrong address: a page that is not the API, a path that does not exist, no server, a redirect', async () => {
    const id = await profile(OLLAMA, { key: null });
    const url = `${LOCAL}/v1/chat/completions`;
    const notReached = { reachable: 'failed', authenticated: 'unknown', modelFound: 'unknown', toolCalling: 'unknown' };
    let x = tester([inline('POST', url, 200, '<html><body>Welcome</body></html>', 'text/html')]);
    expect(report(await run(x.t, id))).toMatchObject({ steps: notReached, message: 'localhost:11434 sent an answer that is not JSON. Check the base URL.' });
    x = tester([inline('POST', url, 404, '404 page not found', 'text/plain')]);
    expect(report(await run(x.t, id))).toMatchObject({ steps: notReached, message: 'localhost:11434 answered HTTP 404: 404 page not found. Check the base URL.' });
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' }) });
    x = tester([], { fetch: async () => Promise.reject(refused) });
    expect(report(await run(x.t, id))).toMatchObject({ steps: notReached, message: `Could not reach ${LOCAL} (ECONNREFUSED).` });
    x = tester([], { fetch: async () => Promise.reject(new TypeError('fetch failed: unexpected redirect')) });
    expect(report(await run(x.t, id))).toMatchObject({ steps: notReached, message: REDIRECT_TEXT });
    expect((await stored(id)).lastTest).toMatchObject({ ok: false, message: REDIRECT_TEXT });
  });

  it('a timeout and a network failure stop at "reachable"', () => {
    expect(errorSteps(new TransientError('localhost:11434 did not answer within 120 s.', null, 'timeout'))).toEqual({
      steps: { reachable: 'failed', authenticated: 'unknown', modelFound: 'unknown', toolCalling: 'unknown' },
      message: 'localhost:11434 did not answer within 120 s.',
    });
    expect(errorSteps(new TransientError('Could not reach https://x.example.com (net::ERR_NAME_NOT_RESOLVED).', null, 'network')).steps.reachable).toBe('failed');
  });
});

describe('Test connection: the pass rule (G3 m7)', () => {
  const answer = (calls: { name: string; args: unknown; argsError?: string }[], stop: CompleteResult['stop'] = 'tools', by = 'm'): CompleteResult => ({
    message: { role: 'assistant', text: '', calls: calls.map((c, i) => ({ id: `c${i}`, ...c })), raw: null },
    usage: { input: 1, cachedInput: 0, cacheWrite: 0, output: 1 },
    usageEstimated: false,
    answeredBy: { model: by, fallbackFrom: null },
    stop,
  });
  const o = { model: 'm', expectedIds: null, maxOutputTokens: 100 };

  it('exactly one call to ping whose value matches /^\\s*ok\\s*$/i', () => {
    for (const v of ['ok', 'OK', ' Ok ', 'ok\n']) expect(judgePing(answer([{ name: 'ping', args: { value: v } }]), o).passed).toBe(true);
    for (const args of [{ value: 'ok.' }, { value: 'okay' }, { value: '' }, { value: 1 }, {}, { val: 'ok' }, null]) {
      expect(judgePing(answer([{ name: 'ping', args }]), o).passed).toBe(false);
    }
    expect(judgePing(answer([{ name: 'ping', args: {} }]), o).message).toBe('The model called ping with no value instead of "ok".');
    expect(judgePing(answer([{ name: 'ping', args: { value: 1 } }]), o).message).toBe('The model called ping with a number instead of "ok".');
    expect(judgePing(answer([{ name: 'Ping', args: { value: 'ok' } }]), o).passed).toBe(false);
    expect(judgePing(answer([{ name: 'ping', args: { value: 'ok' } }, { name: 'ping', args: { value: 'ok' } }]), o).passed).toBe(false);
    for (const stop of ['length', 'filtered', 'malformed'] as const) expect(judgePing(answer([{ name: 'ping', args: { value: 'ok' } }], stop), o).passed).toBe(false);
  });

  it('with expected ids (Anthropic preset), another answering model or a fallback block fails even a correct call', () => {
    const anth = { model: 'claude-test', expectedIds: ['claude-test', 'claude-test-20261101'], maxOutputTokens: 100 };
    expect(judgePing(answer([{ name: 'ping', args: { value: 'ok' } }], 'tools', 'claude-test-20261101'), anth).passed).toBe(true);
    expect(judgePing(answer([{ name: 'ping', args: { value: 'ok' } }], 'tools', 'claude-other'), anth).passed).toBe(false);
    const fb = answer([{ name: 'ping', args: { value: 'ok' } }], 'tools', 'claude-test');
    fb.answeredBy.fallbackFrom = 'claude-test';
    expect(judgePing(fb, anth).passed).toBe(false);
  });

  it('the ping tool is portable to every provider (§3.1 subset)', () => {
    expect(checkToolSpec(PING_TOOL)).toEqual([]);
  });
});

describe('Test connection: the result belongs to the key, origin and model it ran with (UA-11)', () => {
  it('a key replaced while the request ran: the result is returned but not saved, and the new key stays untested', async () => {
    const id = await profile(OPENAI_CHAT);
    const { t } = tester([fixture('openai-chat', 'ping-ok')], {
      wrapFetch: (f) => async (url, init) => {
        const r = await profiles.setKey(id, KEY2);
        if (!r.ok) throw new Error(r.errors.join(' '));
        return f(url, init);
      },
    });
    const r = await run(t, id);
    expect(r).toMatchObject({ ok: true, notSaved: KEY_CHANGED_TEXT, report: { passed: true } });
    expect((await stored(id)).lastTest).toBeUndefined();
    await profiles.activate(id);
    expect((await aiStatus.status()).blockers).toEqual(['Test the connection of "OpenAI" (gpt-test at api.openai.com) in Settings.']);
  });

  it('a model changed while the request ran: not saved either', async () => {
    const id = await profile(OPENAI_CHAT);
    const { t } = tester([fixture('openai-chat', 'ping-ok')], {
      wrapFetch: (f) => async (url, init) => {
        await profiles.save({ ...OPENAI_CHAT, id, model: 'gpt-other' });
        return f(url, init);
      },
    });
    expect(await run(t, id)).toMatchObject({ ok: true, notSaved: TEST_STALE_TEXT });
    expect((await stored(id)).lastTest).toBeUndefined();
  });

  it('the key header changed while the request ran (UA-12): not saved either', async () => {
    const id = await profile(OPENAI_CHAT);
    const { t } = tester([fixture('openai-chat', 'ping-ok')], {
      wrapFetch: (f) => async (url, init) => {
        const r = await profiles.save({ ...OPENAI_CHAT, id, authHeader: 'api-key' });
        if (!r.ok) throw new Error(r.errors.join(' '));
        return f(url, init);
      },
    });
    expect(await run(t, id)).toMatchObject({ ok: true, notSaved: TEST_STALE_TEXT, report: { passed: true } });
    expect((await stored(id)).lastTest).toBeUndefined();
  });

  it('a provider text, a tool value and a model name that echo the key are scrubbed before they leave', async () => {
    const id = await profile(OPENAI_CHAT);
    const url = `${OPENAI}/v1/chat/completions`;
    let x = tester([inline('POST', url, 400, { error: { message: `Invalid parameter near ${KEY.slice(3, 25)} (key ${KEY})`, type: 'invalid_request_error' } })]);
    expect(report(await run(x.t, id)).message).toBe('api.openai.com answered HTTP 400: Invalid parameter near *** (key ***)');
    const echo = {
      model: `gpt-${KEY.slice(0, 20)}`,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ping', arguments: JSON.stringify({ value: KEY.slice(2, 30) }) } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    };
    x = tester([inline('POST', url, 200, echo)]);
    const r = report(await run(x.t, id));
    expect(r.message).toBe('The model called ping with "***" instead of "ok".');
    expect(r.answeredBy).toBe('gpt-***');
  });
});

describe('Test connection: when it cannot run, and Claude Code (§3.8, G3r M6)', () => {
  it('no key yet, a key that cannot be read, a profile that is gone, damaged settings: nothing is sent or recorded', async () => {
    const id = await profile(OPENAI_CHAT, { key: null });
    const x = tester([fixture('openai-chat', 'ping-ok')]);
    expect(await x.t.run(id)).toEqual({ ok: false, errors: ['Enter the API key of "OpenAI" first.'] });
    await profiles.setKey(id, KEY);
    undecryptable.add(KEY);
    expect(await x.t.run(id)).toEqual({ ok: false, errors: [expect.stringMatching(/^The stored API key of "OpenAI" cannot be used: it can no longer be decrypted/)] });
    expect(await x.t.run('p0000ffff')).toEqual({ ok: false, errors: ['This AI profile no longer exists.'] });
    await fs.writeFile(path.join(userData, AI_PROFILES_FILE), '{ not json');
    const damaged = await x.t.run(id);
    expect(!damaged.ok && damaged.errors[0]).toMatch(/^AI settings \(ai-profiles\.json\) are damaged/);
    expect([x.replay.calls.length, x.keys]).toEqual([0, []]);
  });

  it('a second Test of the same profile while one runs gets the same run (one request)', async () => {
    const id = await profile(OPENAI_CHAT);
    const { t, replay } = tester([fixture('openai-chat', 'ping-ok'), fixture('openai-chat', 'end-text')]);
    const [a, b] = await Promise.all([t.run(id), t.run(id)]);
    expect(a).toBe(b);
    expect(a).toMatchObject({ ok: true, report: { passed: true } });
    expect(replay.calls).toHaveLength(1);
    // A finished run is not reused: the next Test sends again.
    expect(await t.run(id)).toMatchObject({ ok: true, report: { passed: false } });
    expect(replay.calls).toHaveLength(2);
  });

  it('Claude Code: a status refresh; passed when it can run jobs; the last test has no origin or model', async () => {
    const read = await profiles.read();
    if (!read.ok) throw new Error(read.problem);
    const claudeId = read.file.profiles.find((p) => p.kind === 'claude-code')!.id;
    const { t, replay } = tester([]);
    expect(await run(t, claudeId)).toMatchObject({
      ok: true,
      notSaved: null,
      report: { passed: true, message: 'Claude Code 2.1.348 is installed and signed in.', steps: null, answeredBy: null, modelLimits: null },
    });
    expect(claudeCalls).toEqual([true]);
    expect((await stored(claudeId)).lastTest).toEqual({ at: T0.toISOString(), ok: true, message: 'Claude Code 2.1.348 is installed and signed in.' });
    claudeView = claudeCard({ available: false, auth: 'signed-out', blockers: ['Claude Code is not signed in. Run "claude" in a terminal and sign in, then check again.'] });
    expect(report(await run(t, claudeId))).toMatchObject({ passed: false, message: 'Claude Code is not signed in. Run "claude" in a terminal and sign in, then check again.' });
    expect(replay.calls).toHaveLength(0);
  });
});
