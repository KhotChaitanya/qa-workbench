import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import type { JobContext } from '../jobs/jobRunner';
import { SchemaVersionGate } from '../schemaVersionGate';
import { SecretStore, type SecretCrypto } from '../secrets/secretStore';
import { AiAnswers } from './aiAnswers';
import { AI_PROFILES_FILE, AiProfiles, keyFingerprint, SerialQueue, testedSettings, type ApiProfile, type SaveInput } from './aiProfiles';
import { AiStatus } from './aiStatus';
import { AiUsageLedger } from './aiUsage';
import type { EngineStats } from './engine/agentEngine';
import { GEMINI_AUTH_TEXT } from './engine/gemini';
import { HttpClient, type HttpLogEntry } from './engine/http';
import { createReplayFetch, parseRecording, type Recording } from './engine/recording';
import { AuthError, QuotaError, RequestError, type CompleteRequest } from './engine/types';
import { createEngineDeps, httpLogLine, makeAdapter, SettingsChangedError, type EngineWiringOptions } from './engineWiring';
import { takeSnapshot, type ApiSnapshot } from './profileSnapshot';

const KEY = 'sk-wiring-TEST-0123456789abcdef';
const KEY2 = 'sk-wiring-NEXT-fedcba9876543210';
const T0 = new Date(2026, 11, 29, 15, 0);

const fixture = (kind: string, name: string): Recording => parseRecording(JSON.parse(readFileSync(path.join(__dirname, 'engine/__fixtures__', kind, `${name}.json`), 'utf8')));
const at = (r: Recording, url: string): Recording => ({ ...r, request: { ...r.request, url } });

let tmp: string;
let userData: string;
let profiles: AiProfiles;
let secrets: SecretStore;
let usage: AiUsageLedger;
let answers: AiAnswers;
let aiStatus: AiStatus;
/** Stored values whose decryption fails (a key that can no longer be read on this computer). */
let undecryptable: Set<string>;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-wire-')));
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
  answers = new AiAnswers(store, queue, { now: () => T0 });
  aiStatus = new AiStatus(profiles, secrets, { status: async () => Promise.reject(new Error('no Claude Code here')) }, usage, { now: () => T0 });
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

const must = async <T extends { ok: boolean }>(p: Promise<T>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};

const GEMINI: SaveInput = { kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' };

/** Saves the profile, stores its key, accepts data sharing, records a passed test, activates it; returns the job snapshot. */
async function ready(input: SaveInput, key: string | null = KEY): Promise<ApiSnapshot> {
  await profiles.ensure();
  const saved = await profiles.save(input);
  if (!saved.ok || saved.view.state !== 'ok') throw new Error(JSON.stringify(saved));
  const v = saved.view.profiles.find((x) => x.profile.name === input.name)!;
  const id = v.profile.id;
  if (key) await must(profiles.setKey(id, key));
  await must(profiles.acceptPrivacy(id, v.origin!));
  await must(profiles.recordTest(id, { ok: true, message: 'ok', target: { origin: v.origin!, model: (input as { model: string }).model, keyFingerprint: key ? keyFingerprint(key) : null, settings: testedSettings(v.profile as ApiProfile) } }));
  await must(profiles.activate(id));
  const snap = takeSnapshot(await aiStatus.check());
  if (!snap.ok || snap.snapshot.kind === 'claude-code') throw new Error(JSON.stringify(snap));
  return snap.snapshot;
}

function job() {
  const lines: string[] = [];
  const masked: string[] = [];
  const ac = new AbortController();
  const ctx = { jobId: 'j1', signal: ac.signal, log: (l: string) => void lines.push(l), mask: (v: string) => void masked.push(v) } as unknown as JobContext<unknown>;
  return { ctx, lines, masked, ac };
}

const request = (snap: ApiSnapshot, signal: AbortSignal): CompleteRequest => ({
  model: snap.model,
  system: 'You write test artefacts.',
  messages: [{ role: 'user', text: 'Do the task.' }],
  tools: [],
  maxOutputTokens: 1000,
  signal,
  firstChangedIndex: null,
});

function wiring(recordings: Recording[], over: Partial<EngineWiringOptions> = {}) {
  const replay = createReplayFetch(recordings);
  const deps = createEngineDeps({ profiles, secrets, usage, answers, fetch: replay.fetch, userAgent: 'QA-Workbench/9.9.9', now: () => T0, http: { sleep: async () => undefined, random: () => 0.5 }, ...over });
  return { deps, replay };
}

const editProfiles = async (change: (p: Record<string, unknown>) => void): Promise<void> => {
  const file = path.join(userData, AI_PROFILES_FILE);
  const f = JSON.parse(await fs.readFile(file, 'utf8')) as { profiles: Record<string, unknown>[] };
  for (const p of f.profiles) if (p.kind !== 'claude-code') change(p);
  await fs.writeFile(file, JSON.stringify(f));
};

describe('engine wiring: one adapter per job from the snapshot (UA-08b, design §3.2, §3.11)', () => {
  const KINDS: { kind: string; input: SaveInput; header: (k: string) => [string, string] }[] = [
    { kind: 'openai-chat', input: { kind: 'openai-chat', name: 'OpenAI', preset: 'openai', model: 'gpt-test' }, header: (k) => ['authorization', `Bearer ${k}`] },
    { kind: 'openai-responses', input: { kind: 'openai-responses', name: 'Responses', preset: 'openai-responses', model: 'gpt-test' }, header: (k) => ['authorization', `Bearer ${k}`] },
    { kind: 'gemini', input: GEMINI, header: (k) => ['x-goog-api-key', k] },
    { kind: 'anthropic', input: { kind: 'anthropic', name: 'Claude API', preset: 'anthropic', model: 'claude-test' }, header: (k) => ['x-api-key', k] },
  ];

  for (const c of KINDS) {
    it(`${c.kind}: sends to the snapshot's address with the key stored at that moment, masked; no key in URLs, bodies or the log`, async () => {
      const snap = await ready(c.input);
      const { deps, replay } = wiring([fixture(c.kind, 'end-text'), fixture(c.kind, 'end-text')]);
      const j = job();
      const adapter = await deps.adapter(j.ctx, snap);
      const first = await adapter.complete(request(snap, j.ac.signal));
      expect(first.stop).toBe('end');
      // The QA replaces the key during the job: same origin, same reference; the next request uses it.
      await must(profiles.setKey(snap.profileId, KEY2));
      await adapter.complete(request(snap, j.ac.signal));

      const [name, v1] = c.header(KEY);
      expect(replay.calls.map((x) => x.headers[name])).toEqual([v1, c.header(KEY2)[1]]);
      expect(replay.calls.every((x) => x.headers['user-agent'] === 'QA-Workbench/9.9.9')).toBe(true);
      expect(j.masked).toEqual([KEY, KEY2]);
      expect(JSON.stringify(replay.calls.map((x) => [x.url, x.body]))).not.toContain('sk-wiring');
      expect(j.lines).toHaveLength(2);
      expect(j.lines.every((l) => l.startsWith(`[ai] http ${snap.host} ${snap.model}: HTTP 200 in `))).toBe(true);
      expect(j.lines.join('\n')).not.toContain('sk-wiring');
    });
  }

  it('the key is set on the adapter only for the request and taken out after it, also when the request fails', async () => {
    const snap = await ready(KINDS[0]!.input);
    const keys: (string | null)[] = [];
    const { deps } = wiring([fixture('openai-chat', 'end-text'), fixture('openai-chat', '401')], {
      adapterFactory: (s, http) => {
        const m = makeAdapter(s, http);
        return { adapter: m.adapter, setKey: (k) => (keys.push(k), m.setKey(k)) };
      },
    });
    const j = job();
    const adapter = await deps.adapter(j.ctx, snap);
    await adapter.complete(request(snap, j.ac.signal));
    await expect(adapter.complete(request(snap, j.ac.signal))).rejects.toBeInstanceOf(AuthError);
    expect(keys).toEqual([KEY, null, KEY, null]);
  });

  it('a keyless local profile sends no key and masks nothing; the re-check still runs', async () => {
    const snap = await ready({ kind: 'openai-chat', name: 'Local', preset: 'ollama', model: 'llama3' }, null);
    expect(snap.keyRef).toBeNull();
    const local = at(fixture('openai-chat', 'end-text'), 'http://localhost:11434/v1/chat/completions');
    const { deps, replay } = wiring([local, local]);
    const j = job();
    const adapter = await deps.adapter(j.ctx, snap);
    await adapter.complete(request(snap, j.ac.signal));
    expect(replay.calls[0]!.headers.authorization).toBeUndefined();
    expect(j.masked).toEqual([]);
    await must(profiles.save({ kind: 'openai-chat', id: snap.profileId, name: 'Local', preset: 'ollama', model: 'qwen3' }));
    await expect(adapter.complete(request(snap, j.ac.signal))).rejects.toThrow('its model changed');
    expect(replay.calls).toHaveLength(1);
  });

  describe('re-check before every request (§3.11, G3r B2): a changed profile stops the job before anything is sent', () => {
    const cases: [string, (snap: ApiSnapshot) => Promise<unknown>, string][] = [
      ['profile removed', async (s) => {
        await must(profiles.activate(null));
        await must(profiles.remove(s.profileId));
      }, 'the profile was removed'],
      ['provider type changed', () => editProfiles((p) => Object.assign(p, { kind: 'anthropic', preset: 'custom', authHeader: 'x-api-key' })), 'its provider type changed'],
      ['address changed', () => editProfiles((p) => Object.assign(p, { baseUrl: 'https://gemini-gateway.example.com' })), 'its address changed'],
      ['model changed', (s) => must(profiles.save({ ...GEMINI, id: s.profileId, model: 'gemini-other' })), 'its model changed'],
      ['data sharing no longer accepted', () => editProfiles((p) => {
        delete p.privacyAcceptedOrigin;
      }), 'sending data to https://generativelanguage.googleapis.com is no longer accepted'],
      ['key removed', (s) => must(profiles.clearKey(s.profileId)), 'its API key was removed'],
      ['key no longer readable', async () => {
        undecryptable.add(KEY);
      }, 'its API key cannot be read'],
      ['settings file damaged', () => fs.writeFile(path.join(userData, AI_PROFILES_FILE), '{"schemaVersion": 1, "profiles": ['), 'the AI settings file cannot be read'],
    ];
    for (const [label, change, why] of cases) {
      it(label, async () => {
        const snap = await ready(GEMINI);
        const { deps, replay } = wiring([fixture('gemini', 'end-text')]);
        const j = job();
        const adapter = await deps.adapter(j.ctx, snap);
        await change(snap);
        const e = await adapter.complete(request(snap, j.ac.signal)).catch((x: unknown) => x);
        expect(e).toBeInstanceOf(SettingsChangedError);
        expect(e).toBeInstanceOf(RequestError); // mapped to "failed, nothing applied" (§3.7)
        expect((e as Error).message).toBe(`The settings of the AI provider changed while the job ran (${why}), so it stopped before sending the next request.`);
        expect(replay.calls).toEqual([]);
        expect(j.masked).toEqual([]);
      });
    }

    it('a change after the first request stops the second one', async () => {
      const snap = await ready(GEMINI);
      const { deps, replay } = wiring([fixture('gemini', 'end-text'), fixture('gemini', 'end-text')]);
      const j = job();
      const adapter = await deps.adapter(j.ctx, snap);
      await adapter.complete(request(snap, j.ac.signal));
      await must(profiles.activate(null)); // another profile made active is fine; this is about the profile itself
      await adapter.complete(request(snap, j.ac.signal)); // still the same profile: goes out
      await must(profiles.clearKey(snap.profileId));
      await expect(adapter.complete(request(snap, j.ac.signal))).rejects.toThrow('its API key was removed');
      expect(replay.calls).toHaveLength(2);
    });

    it('a job cancelled during the re-check does not even try to send', async () => {
      const snap = await ready(GEMINI);
      let attempts = 0;
      const replay = createReplayFetch([fixture('gemini', 'end-text')]);
      const { deps } = wiring([], {
        fetch: (url, init) => {
          attempts++;
          return replay.fetch(url, init);
        },
      });
      const j = job();
      const adapter = await deps.adapter(j.ctx, snap);
      const pending = adapter.complete(request(snap, j.ac.signal)); // the re-check reads the settings first
      j.ac.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(attempts).toBe(0);
    });
  });

  it("each response's usage goes into the ledger; a quota answer becomes the profile's last quota event", async () => {
    const snap = await ready(GEMINI);
    const { deps } = wiring([fixture('gemini', 'end-text'), fixture('gemini', '429-per-day')]);
    const j = job();
    const adapter = await deps.adapter(j.ctx, snap);
    const r = await adapter.complete(request(snap, j.ac.signal));
    expect(await usage.today(snap.profileId)).toEqual({ inputTokens: r.usage.input, cachedInputTokens: r.usage.cachedInput, cacheWriteTokens: r.usage.cacheWrite, outputTokens: r.usage.output, requests: 1 });
    expect(r.usage.input + r.usage.cachedInput).toBeGreaterThan(0);
    const e = await adapter.complete(request(snap, j.ac.signal)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(QuotaError);
    const q = e as QuotaError;
    expect(await usage.lastQuota(snap.profileId)).toEqual({ at: T0.toISOString(), resetsAt: q.resetsAt === null ? null : new Date(q.resetsAt).toISOString() });
    expect((await usage.today(snap.profileId)).requests).toBe(1);
    expect(j.lines[1]).toMatch(/^\[ai\] http generativelanguage\.googleapis\.com gemini-test: HTTP 429 in \d+ ms \(attempt 1, quota\)$/);
  });

  it('daily cap: off, below and reached (§3.10)', async () => {
    const off = await ready(GEMINI);
    const { deps } = wiring([]);
    expect(await deps.dailyCap(off)).toBeNull();
    await must(profiles.save({ ...GEMINI, id: off.profileId, dailyTokenCap: 10_000 }));
    const snap = takeSnapshot(await aiStatus.check());
    if (!snap.ok || snap.snapshot.kind === 'claude-code') throw new Error('not ready');
    expect(snap.snapshot.dailyTokenCap).toBe(10_000);
    await usage.record(off.profileId, { input: 6000, cachedInput: 2000, cacheWrite: 1000, output: 999 });
    expect(await deps.dailyCap(snap.snapshot)).toBeNull();
    await usage.record(off.profileId, { input: 0, cachedInput: 0, cacheWrite: 0, output: 1 });
    expect(await deps.dailyCap(snap.snapshot)).toBe('Daily AI token cap of "Gemini" reached (10000 of 10000 tokens today).');
  });

  const lastTestOf = async (id: string) => {
    const read = await profiles.read();
    if (!read.ok) throw new Error(read.problem);
    return read.file.profiles.find((p) => p.id === id)!.lastTest;
  };

  it("a refused key marks the profile's test failed, only for the snapshot's origin and model and after a request was sent", async () => {
    const snap = await ready(GEMINI);
    const { deps } = wiring([fixture('gemini', '400-api-key-invalid')]);
    // No request of the job was sent: nothing to mark.
    await deps.keyRefused(snap, 'refused before sending');
    expect(await lastTestOf(snap.profileId)).toMatchObject({ ok: true, message: 'ok' });
    const j = job();
    const adapter = await deps.adapter(j.ctx, snap);
    expect(await adapter.complete(request(snap, j.ac.signal)).catch((e: unknown) => e)).toBeInstanceOf(AuthError);
    await deps.keyRefused(snap, GEMINI_AUTH_TEXT);
    expect(await lastTestOf(snap.profileId)).toEqual({ at: T0.toISOString(), ok: false, message: GEMINI_AUTH_TEXT, origin: snap.origin, model: 'gemini-test' });
    // The profile moved on to another model meanwhile: its (new) state is not marked by the old job.
    await must(profiles.save({ ...GEMINI, id: snap.profileId, model: 'gemini-other' }));
    await deps.keyRefused(snap, 'refused');
    expect((await lastTestOf(snap.profileId))?.message).not.toBe('refused');
  });

  it('a key replaced after the refused request is not marked by the old job (UA-11: the result is bound to the key sent)', async () => {
    const snap = await ready(GEMINI);
    const { deps } = wiring([fixture('gemini', '400-api-key-invalid')]);
    const j = job();
    const adapter = await deps.adapter(j.ctx, snap);
    expect(await adapter.complete(request(snap, j.ac.signal)).catch((e: unknown) => e)).toBeInstanceOf(AuthError);
    await must(profiles.setKey(snap.profileId, KEY2));
    await deps.keyRefused(snap, GEMINI_AUTH_TEXT);
    expect(await lastTestOf(snap.profileId)).toBeUndefined();
  });

  it('turns answered by a fallback model are kept per proposal (§3.4d)', async () => {
    const snap = await ready({ kind: 'anthropic', name: 'Claude API', preset: 'anthropic', model: 'claude-test' });
    const { deps } = wiring([]);
    const stats: EngineStats = {
      turns: 5, usage: { input: 1, cachedInput: 0, cacheWrite: 0, output: 1 }, usedTokens: 2, usageEstimated: false,
      turnsByModel: { 'claude-test': 3, 'claude-other': 2 }, fallbackTurns: 2, fallbackModels: { 'claude-other': 2 },
    };
    await deps.fallbackAnswers('f81d4fae-7dec-11d0-a765-00a0c91e6bf6', snap, stats);
    expect(await answers.get('f81d4fae-7dec-11d0-a765-00a0c91e6bf6')).toEqual({ at: T0.toISOString(), profileId: snap.profileId, model: 'claude-test', turns: 5, fallbackTurns: 2, answeredBy: { 'claude-other': 2 } });
  });

  it('model names that carry the key are scrubbed after the request; names that are not model ids are stored as unnamed-model (UA-12)', async () => {
    const snap = await ready({ kind: 'anthropic', name: 'Claude API', preset: 'anthropic', model: 'claude-test' });
    const rec = fixture('anthropic', 'fallback-answer');
    const body = structuredClone(rec.response.body) as { model: string; content: { type: string; from?: { model: string } }[] };
    body.model = `claude-${KEY}`;
    body.content[0]!.from!.model = `claude-test-${KEY}`;
    const { deps } = wiring([{ ...rec, response: { ...rec.response, body } }]);
    const j = job();
    const adapter = await deps.adapter(j.ctx, snap);
    const r = await adapter.complete(request(snap, j.ac.signal));
    expect(r.answeredBy).toEqual({ model: 'claude-***', fallbackFrom: 'claude-test-***' });

    const PID = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf7';
    const stats: EngineStats = {
      turns: 4, usage: { input: 1, cachedInput: 0, cacheWrite: 0, output: 1 }, usedTokens: 2, usageEstimated: false,
      turnsByModel: {}, fallbackTurns: 3, fallbackModels: { [r.answeredBy.model]: 1, 'claude-other': 1, 'a model with spaces': 1 },
    };
    await deps.fallbackAnswers(PID, snap, stats);
    expect((await answers.get(PID))?.answeredBy).toEqual({ 'unnamed-model': 2, 'claude-other': 1 });
    const stored = await fs.readFile(path.join(userData, 'ai-answers.json'), 'utf8');
    for (let i = 0; i + 8 <= KEY.length; i++) expect(stored).not.toContain(KEY.slice(i, i + 8));
  });

  it('a keyless profile keeps the names as sent (nothing to scrub)', async () => {
    const snap = await ready({ kind: 'openai-chat', name: 'Local', preset: 'ollama', model: 'llama3' }, null);
    const { deps } = wiring([at(fixture('openai-chat', 'end-text'), 'http://localhost:11434/v1/chat/completions')]);
    const j = job();
    const adapter = await deps.adapter(j.ctx, snap);
    const r = await adapter.complete(request(snap, j.ac.signal));
    expect(r.answeredBy.fallbackFrom).toBeNull();
    expect(r.answeredBy.model).not.toContain('***');
  });

  it('an adapter is not made for a key header that does not fit the provider type', () => {
    const http = new HttpClient({ fetch: async () => Promise.reject(new Error('unused')), userAgent: 'x' });
    const snap = { kind: 'gemini', profileId: 'p00000009', name: 'Odd', preset: 'gemini', provider: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com', origin: 'https://generativelanguage.googleapis.com', host: 'generativelanguage.googleapis.com', model: 'gemini-test', authHeader: 'bearer', keyRef: 'ai:p00000009:00000000', tokenField: null, reasoningEffort: null, contextTokens: 1000, maxOutputTokens: 100, requestTimeoutS: 300, dailyTokenCap: null } as const;
    expect(() => makeAdapter(snap, http)).toThrow('The profile "Odd" has a key header (bearer) that does not fit its provider type. Check it in Settings.');
  });
});

describe('httpLogLine (design §3.2: host, model, status, duration; never headers, bodies or keys)', () => {
  const e = (over: Partial<HttpLogEntry>): HttpLogEntry => ({ host: 'api.example.com', model: 'm-1', status: 200, durationMs: 812, attempt: 1, outcome: 'ok', ...over });
  it('formats answers, errors and retries', () => {
    expect(httpLogLine(e({ requestId: 'req_01ABC' }))).toBe('http api.example.com m-1: HTTP 200 in 812 ms (attempt 1, request req_01ABC)');
    expect(httpLogLine(e({ status: 529, outcome: 'error', errorKind: 'transient', attempt: 2 }))).toBe('http api.example.com m-1: HTTP 529 in 812 ms (attempt 2, transient)');
    expect(httpLogLine(e({ status: null, outcome: 'error', errorKind: 'transient', durationMs: 300000 }))).toBe('http api.example.com m-1: no answer in 300000 ms (attempt 1, transient)');
    expect(httpLogLine(e({ status: null, outcome: 'retry', errorKind: 'quota', durationMs: 0 }))).toBe('http api.example.com m-1: retrying after quota (attempt 1)');
  });
});
