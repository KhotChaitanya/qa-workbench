import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SchemaVersionGate } from '../schemaVersionGate';
import { validateData } from '../schemas';
import { SecretStore, type SecretCrypto } from '../secrets/secretStore';
import {
  AI_PROFILES_FILE,
  AiProfiles,
  isLoopback,
  KEY_CHANGED_TEXT,
  keyFingerprint,
  keyProblem,
  keyRef,
  originOf,
  type ApiProfile,
  type ClaudeCodeProfile,
  type ProfilesView,
  type SaveInput,
  TEST_STALE_TEXT,
  testedSettings,
} from './aiProfiles';

const T0 = new Date('2026-12-29T10:00:00Z');
const KEY = 'AIzaTestKey0123456789abcdefghijkl';

function fakeCrypto() {
  const s = { available: true };
  const crypto: SecretCrypto = {
    isAvailable: async () => s.available,
    encrypt: async (plain) => Buffer.from(`x:${plain}`, 'utf8'),
    decrypt: async (blob) => ({ value: blob.toString('utf8').slice(2), shouldReEncrypt: false }),
  };
  return { crypto, s };
}

let tmp: string;
let userData: string;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-aip-')));
  userData = path.join(tmp, 'userData');
  await fs.mkdir(userData);
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

function env() {
  const store = new FileStore(userData, { gate: new SchemaVersionGate() });
  const { crypto, s } = fakeCrypto();
  const secrets = new SecretStore(path.join(userData, 'secrets'), crypto);
  let n = 0;
  const profiles = new AiProfiles(store, secrets, undefined, { now: () => T0, randomId: () => `p${(++n).toString(16).padStart(8, '0')}` });
  return { store, secrets, profiles, cryptoState: s };
}

const fileOnDisk = async (): Promise<Record<string, unknown>> => JSON.parse(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')) as Record<string, unknown>;
const ok = (v: ProfilesView): Extract<ProfilesView, { state: 'ok' }> => {
  if (v.state !== 'ok') throw new Error(v.problem);
  return v;
};
const gemini = (over: Partial<Extract<SaveInput, { preset: string }>> = {}): SaveInput => ({ kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test', ...over });

async function added(profiles: AiProfiles, input: SaveInput = gemini()): Promise<ApiProfile> {
  const r = await profiles.save(input);
  if (!r.ok) throw new Error(r.errors.join('; '));
  const v = ok(r.view);
  return v.profiles[v.profiles.length - 1]!.profile as ApiProfile;
}

describe('AiProfiles: first-start migration (§3.9)', () => {
  it('fresh install: one Claude Code profile, inactive, without acceptance; later starts leave the file alone', async () => {
    const { profiles } = env();
    expect(await profiles.ensure()).toBe('fresh');
    expect(await fileOnDisk()).toEqual({ schemaVersion: 1, profiles: [{ id: 'p00000001', name: 'Claude Code', kind: 'claude-code' }] });
    const before = await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8');
    await fs.writeFile(path.join(userData, 'ai.json'), '{"schemaVersion":1}');
    expect(await profiles.ensure()).toBe('exists');
    expect(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')).toBe(before);
  });

  it('upgrade (ai.json, or userData/claude/ from an earlier job): Claude Code active with the acceptance carried over', async () => {
    for (const mark of ['ai.json', 'claude']) {
      await fs.rm(userData, { recursive: true, force: true });
      await fs.mkdir(userData);
      if (mark === 'claude') await fs.mkdir(path.join(userData, 'claude'));
      else await fs.writeFile(path.join(userData, mark), '{"schemaVersion":1}');
      const { profiles } = env();
      expect(await profiles.ensure()).toBe('upgrade');
      expect(await fileOnDisk()).toEqual({
        schemaVersion: 1,
        active: 'p00000001',
        profiles: [{ id: 'p00000001', name: 'Claude Code', kind: 'claude-code', dataSharingAcceptedAt: T0.toISOString(), dataSharingCarriedOver: true }],
      });
    }
  });

  it('a file deleted while the app runs comes back fresh and inactive, never as a migration', async () => {
    await fs.writeFile(path.join(userData, 'ai.json'), '{"schemaVersion":1}');
    const { profiles } = env();
    await profiles.ensure();
    await fs.rm(path.join(userData, AI_PROFILES_FILE));
    const v = ok(await profiles.list());
    expect([v.active, (v.profiles[0]!.profile as ClaudeCodeProfile).dataSharingAcceptedAt]).toEqual([null, undefined]);
  });
});

describe('AiProfiles: damaged file and Reset (§3.8, G3r m5, M7)', () => {
  it('reports a damaged file, refuses every change, never overwrites it; Reset removes it and all ai: keys only', async () => {
    const { profiles, secrets } = env();
    await profiles.ensure();
    const p = await added(profiles);
    await profiles.setKey(p.id, KEY);
    await secrets.set('jira:token', 'jira-secret');
    // Damage the QA can read: no meaningless root path for broken JSON; the field path for a schema error.
    const cases: [string, RegExp][] = [
      ['{nope', /are damaged \(not valid JSON: .*Reset AI settings/],
      [JSON.stringify({ schemaVersion: 1, profiles: [{ id: 'p1', name: 'x', kind: 'gemini' }] }), /are damaged \(\/profiles\/0\S* .*Reset AI settings/],
    ];
    for (const [bad, text] of cases) {
      await fs.writeFile(path.join(userData, AI_PROFILES_FILE), bad);
      const v = await profiles.list();
      expect(v.state).toBe('damaged');
      if (v.state === 'damaged') expect(v.problem).toMatch(text);
      const r = await profiles.activate(null);
      expect(r.ok).toBe(false);
      expect(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')).toBe(bad);
    }
    const after = ok(await profiles.reset());
    expect(after.active).toBeNull();
    expect(after.profiles.map((x) => [x.profile.kind, (x.profile as ClaudeCodeProfile).dataSharingAcceptedAt])).toEqual([['claude-code', undefined]]);
    expect(await secrets.refs('ai:')).toEqual([]);
    expect(await secrets.refs('jira:')).toEqual(['jira:token']);
  });

  it('treats duplicate ids, two Claude Code profiles and an unknown active id as damage', async () => {
    const { profiles } = env();
    const cc = { name: 'Claude Code', kind: 'claude-code' };
    for (const f of [
      { schemaVersion: 1, profiles: [{ id: 'p00000001', ...cc }, { id: 'p00000001', ...cc, name: 'B' }] },
      { schemaVersion: 1, profiles: [{ id: 'p00000001', ...cc }, { id: 'p00000002', ...cc }] },
      { schemaVersion: 1, active: 'p00000009', profiles: [{ id: 'p00000001', ...cc }] },
    ]) {
      await fs.writeFile(path.join(userData, AI_PROFILES_FILE), JSON.stringify(f));
      expect((await profiles.list()).state).toBe('damaged');
    }
  });

  it('turns AI off for a file written by a newer version', async () => {
    const { profiles } = env();
    await fs.writeFile(path.join(userData, AI_PROFILES_FILE), JSON.stringify({ schemaVersion: 2, profiles: [] }));
    const v = await profiles.list();
    expect(v.state === 'damaged' && v.problem).toMatch(/newer QA Workbench/);
  });
});

describe('AiProfiles: save (§3.8)', () => {
  it('fills preset defaults and stores no key field', async () => {
    const { profiles } = env();
    await profiles.ensure();
    const p = await added(profiles);
    expect(p).toEqual({
      id: 'p00000002',
      name: 'Gemini',
      kind: 'gemini',
      preset: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-test',
      authHeader: 'x-goog-api-key',
      contextTokens: 200_000,
      maxOutputTokens: 32_768,
      requestTimeoutS: 300,
    });
    const chat = await added(profiles, { kind: 'openai-chat', name: 'OR', preset: 'openrouter', model: 'openai/gpt-test', reasoningEffort: 'low' });
    expect([chat.tokenField, chat.reasoningEffort, chat.authHeader]).toEqual(['max_tokens', 'low', 'bearer']);
    const local = await added(profiles, { kind: 'openai-chat', name: 'Local', preset: 'ollama', model: 'llama3.3:70b' });
    expect([local.authHeader, local.baseUrl, local.contextTokens, local.maxOutputTokens]).toEqual(['none', 'http://localhost:11434/v1', 32_768, 8_192]);
    const anth = await added(profiles, { kind: 'anthropic', name: 'Claude API', preset: 'anthropic', model: 'claude-sonnet-5-6' });
    expect([anth.requestTimeoutS, anth.maxOutputTokens]).toEqual([600, 32_768]);
  });

  it('refuses bad addresses, model ids, headers, limits and settings the provider does not take', async () => {
    const { profiles } = env();
    await profiles.ensure();
    const cases: [SaveInput, RegExp][] = [
      [gemini({ baseUrl: 'http://example.com' }), /https/i],
      [gemini({ baseUrl: 'https://user:pw@example.com' }), /./],
      [gemini({ model: '../v1/files' }), /model id/],
      [gemini({ model: 'models/gemini x' }), /model id/],
      [{ kind: 'openai-chat', name: 'X', preset: 'custom', baseUrl: 'https://llm.example.com/v1', model: 'm', authHeader: 'none' }, /localhost/],
      [gemini({ tokenField: 'max_tokens' }), /token field/],
      [{ kind: 'openai-chat', name: 'G', preset: 'groq', model: 'm', reasoningEffort: 'high' }, /reasoning effort/],
      [{ kind: 'anthropic', name: 'A', preset: 'anthropic', model: 'claude-x', maxOutputTokens: 64_000 }, /between 256 and 32768/],
      [gemini({ contextTokens: 32_768, maxOutputTokens: 32_768 }), /smaller than the context/],
      [gemini({ dailyTokenCap: 500 }), /daily token cap/],
      [gemini({ requestTimeoutS: 5 }), /timeout/],
      // The ranges (PROFILE_LIMITS, UA-12), named in the texts.
      [gemini({ contextTokens: 8_192 }), /^The context size must be between 16384 and 2000000 tokens\.$/],
      [gemini({ contextTokens: 3_000_000 }), /^The context size must be between 16384 and 2000000 tokens\.$/],
      [gemini({ requestTimeoutS: 901 }), /^The request timeout must be between 30 and 900 seconds\.$/],
      [gemini({ dailyTokenCap: 2_000_000_000 }), /^The daily token cap must be between 10000 and 1000000000 tokens, or off\.$/],
      [gemini({ maxOutputTokens: 255 }), /^The output limit must be between 256 and 65536 tokens for this provider\.$/],
      [gemini({ preset: 'openai' }), /Unknown provider preset/],
      [gemini({ name: '  ' }), /name/],
      [{ kind: 'claude-code', name: 'Second' }, /already a Claude Code profile/],
    ];
    for (const [input, re] of cases) {
      const r = await profiles.save(input);
      expect(r.ok, JSON.stringify(input)).toBe(false);
      if (!r.ok) expect(r.errors.join(' ')).toMatch(re);
    }
    const p = await added(profiles);
    const kindChange = await profiles.save({ id: p.id, kind: 'anthropic', name: 'X', preset: 'anthropic', model: 'claude-x' });
    expect(!kindChange.ok && kindChange.errors[0]).toMatch(/cannot be changed/);
    expect((await profiles.save(gemini({ id: 'p0000ffff' }))).ok).toBe(false);
  });

  it('a new origin deletes the old key and clears acceptance, test and qualification; a new model on the same origin keeps them', async () => {
    const { profiles, secrets, store } = env();
    await profiles.ensure();
    const p = await added(profiles, { kind: 'openai-chat', name: 'C', preset: 'custom', baseUrl: 'https://a.example.com/v1', model: 'm1' });
    await profiles.setKey(p.id, KEY);
    await profiles.acceptPrivacy(p.id, 'https://a.example.com');
    await profiles.recordTest(p.id, { ok: true, message: 'ok', target: { origin: 'https://a.example.com', model: 'm1', keyFingerprint: keyFingerprint(KEY), settings: 'custom/bearer' } });
    const f = await fileOnDisk();
    (f.profiles as Record<string, unknown>[])[1]!.qualification = { at: T0.toISOString(), model: 'm1', evalVersion: 1, passed: true, summary: 's' };
    await store.writeAtomic(AI_PROFILES_FILE, JSON.stringify(f));

    const sameOrigin = await added(profiles, { id: p.id, kind: 'openai-chat', name: 'C', preset: 'custom', baseUrl: 'https://a.example.com/v2', model: 'm2' });
    expect([sameOrigin.privacyAcceptedOrigin, sameOrigin.lastTest?.model, sameOrigin.qualification?.model]).toEqual(['https://a.example.com', 'm1', 'm1']);
    expect(await secrets.status(keyRef(p.id, 'https://a.example.com'))).toBe('ok');

    const moved = await added(profiles, { id: p.id, kind: 'openai-chat', name: 'C', preset: 'custom', baseUrl: 'https://b.example.com/v1', model: 'm2' });
    expect([moved.privacyAcceptedOrigin, moved.lastTest, moved.qualification]).toEqual([undefined, undefined, undefined]);
    expect(await secrets.status(keyRef(p.id, 'https://a.example.com'))).toBe('missing');
    const view = ok(await profiles.list()).profiles.find((x) => x.profile.id === p.id)!;
    expect([view.origin, view.key]).toEqual(['https://b.example.com', 'missing']);
  });

  it('a save that changes the preset or the key header at the same address clears the last test; other settings keep it (UA-12)', async () => {
    const { profiles, secrets } = env();
    await profiles.ensure();
    const base = { kind: 'openai-chat', name: 'C', preset: 'custom', baseUrl: 'https://a.example.com/v1', model: 'm1' } as const;
    const p = await added(profiles, base);
    await profiles.setKey(p.id, KEY);
    const target = (settings: string) => ({ origin: 'https://a.example.com', model: 'm1', keyFingerprint: keyFingerprint(KEY), settings });
    expect(testedSettings(p)).toBe('custom/bearer');
    expect((await profiles.recordTest(p.id, { ok: true, message: 'ok', target: target('custom/bearer') })).ok).toBe(true);

    // Name, context, output limit, effort, timeout and cap do not change how the request is authenticated or which preset rules apply.
    let q = await added(profiles, { ...base, id: p.id, name: 'C2', contextTokens: 65_536, maxOutputTokens: 4_096, reasoningEffort: 'low', requestTimeoutS: 120, dailyTokenCap: 50_000 });
    expect(q.lastTest?.ok).toBe(true);

    // Another key header: the old result no longer says anything; the key (bound to the origin) stays.
    q = await added(profiles, { ...base, id: p.id, authHeader: 'api-key' });
    expect(q.lastTest).toBeUndefined();
    expect(await secrets.status(keyRef(p.id, 'https://a.example.com'))).toBe('ok');
    const old = await profiles.recordTest(p.id, { ok: true, message: 'ok', target: target('custom/bearer') });
    expect(!old.ok && old.errors[0]).toBe(TEST_STALE_TEXT);
    expect((await profiles.recordTest(p.id, { ok: true, message: 'ok', target: target('custom/api-key') })).ok).toBe(true);

    // Another preset at the same address (OpenAI preset → Custom with the OpenAI address).
    const o = await added(profiles, { kind: 'openai-chat', name: 'O', preset: 'openai', model: 'gpt-test' });
    await profiles.setKey(o.id, KEY);
    const ot = { origin: 'https://api.openai.com', model: 'gpt-test', keyFingerprint: keyFingerprint(KEY), settings: 'openai/bearer' };
    expect((await profiles.recordTest(o.id, { ok: true, message: 'ok', target: ot })).ok).toBe(true);
    const moved = await added(profiles, { kind: 'openai-chat', id: o.id, name: 'O', preset: 'custom', baseUrl: 'https://api.openai.com/v1', model: 'gpt-test' });
    expect([moved.preset, moved.lastTest]).toEqual(['custom', undefined]);
    expect(await secrets.status(keyRef(o.id, 'https://api.openai.com'))).toBe('ok');
  });
});

describe('AiProfiles: keys (§3.8, G3 B4, M3)', () => {
  it('stores the key under the origin-bound reference, write-only; clears the last test; never returns it', async () => {
    const { profiles, secrets } = env();
    await profiles.ensure();
    const p = await added(profiles);
    await profiles.setKey(p.id, 'AIzaOlderKey-0123456789');
    await profiles.recordTest(p.id, { ok: true, message: 'ok', target: { origin: 'https://generativelanguage.googleapis.com', model: 'gemini-test', keyFingerprint: keyFingerprint('AIzaOlderKey-0123456789'), settings: 'gemini/x-goog-api-key' } });
    expect(ok(await profiles.list()).profiles[1]!.profile.lastTest?.ok).toBe(true);
    const r = await profiles.setKey(p.id, `  ${KEY}\n`);
    expect(r.ok).toBe(true);
    expect(await secrets.get(keyRef(p.id, 'https://generativelanguage.googleapis.com'))).toEqual({ state: 'ok', value: KEY });
    expect(keyRef(p.id, 'https://generativelanguage.googleapis.com')).toMatch(/^ai:p00000002:[0-9a-f]{8}$/);
    if (r.ok) {
      const v = ok(r.view).profiles.find((x) => x.profile.id === p.id)!;
      expect([v.key, v.profile.lastTest]).toEqual(['ok', undefined]);
      expect(JSON.stringify(r.view)).not.toContain(KEY);
    }
    expect(JSON.stringify(await profiles.list())).not.toContain(KEY);
    expect(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')).not.toContain(KEY);
    expect((await profiles.clearKey(p.id)).ok).toBe(true);
    expect(await secrets.status(keyRef(p.id, 'https://generativelanguage.googleapis.com'))).toBe('missing');
  });

  it('refuses bad keys, unavailable secure storage, Claude Code and keyless profiles', async () => {
    const { profiles, cryptoState } = env();
    await profiles.ensure();
    const p = await added(profiles);
    for (const bad of ['', 'a b', 'a\u0007b', 'x'.repeat(4097)]) expect((await profiles.setKey(p.id, bad)).ok).toBe(false);
    cryptoState.available = false;
    const r = await profiles.setKey(p.id, KEY);
    expect(!r.ok && r.errors[0]).toMatch(/Secure storage is not available/);
    cryptoState.available = true;
    expect((await profiles.setKey('p00000001', KEY)).ok).toBe(false);
    const local = await added(profiles, { kind: 'openai-chat', name: 'Local', preset: 'ollama', model: 'llama3' });
    expect((await profiles.setKey(local.id, KEY)).ok).toBe(false);
    expect(ok(await profiles.list()).profiles.find((x) => x.profile.id === local.id)!.key).toBe('not-needed');
  });

  it('runs every write on one queue: a key set right after an origin change lands under the new origin', async () => {
    const { profiles, secrets } = env();
    await profiles.ensure();
    const p = await added(profiles, { kind: 'openai-chat', name: 'C', preset: 'custom', baseUrl: 'https://a.example.com/v1', model: 'm' });
    await Promise.all([profiles.save({ id: p.id, kind: 'openai-chat', name: 'C', preset: 'custom', baseUrl: 'https://b.example.com/v1', model: 'm' }), profiles.setKey(p.id, KEY)]);
    expect(await secrets.status(keyRef(p.id, 'https://b.example.com'))).toBe('ok');
    expect(await secrets.status(keyRef(p.id, 'https://a.example.com'))).toBe('missing');
  });
});

describe('AiProfiles: stored texts never keep the key (UA-10, a second layer behind the callers, G3 M3)', () => {
  const G = 'https://generativelanguage.googleapis.com';
  const KEY2 = 'AIzaSecondKey9876543210zyxwvutsrqpo';
  const rawFile = async () => fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8');
  const stored = async (id: string) => (JSON.parse(await rawFile()) as { profiles: ApiProfile[] }).profiles.find((x) => x.id === id)!;
  /** Puts texts into the file as a writer that did not scrub would. */
  async function plant(store: FileStore, id: string, text: string) {
    const f = JSON.parse(await rawFile()) as { profiles: Record<string, unknown>[] };
    const p = f.profiles.find((x) => x.id === id)!;
    p.lastTest = { at: T0.toISOString(), ok: false, message: `test said ${text}`, origin: G, model: 'gemini-test' };
    p.qualification = { at: T0.toISOString(), model: 'gemini-test', evalVersion: 1, passed: false, summary: `eval saw ${text}` };
    await store.writeAtomic(AI_PROFILES_FILE, JSON.stringify(f));
  }

  it('a test message is scrubbed when recorded, before it is cut to 500 characters, so the file never holds it', async () => {
    const { profiles } = env();
    await profiles.ensure();
    const p = await added(profiles);
    await profiles.setKey(p.id, KEY);
    await profiles.recordTest(p.id, { ok: false, message: `HTTP 400: key ${KEY} invalid; ends ${KEY.slice(-10)}`, target: { origin: G, model: 'gemini-test', keyFingerprint: keyFingerprint(KEY), settings: 'gemini/x-goog-api-key' } });
    expect(ok(await profiles.list()).profiles[1]!.profile.lastTest!.message).toBe('HTTP 400: key *** invalid; ends ***');
    await profiles.recordTest(p.id, { ok: false, message: `${'x'.repeat(495)}${KEY}`, target: { origin: G, model: 'gemini-test', keyFingerprint: keyFingerprint(KEY), settings: 'gemini/x-goog-api-key' } });
    expect((await stored(p.id)).lastTest!.message).toBe(`${'x'.repeat(495)}***`);
    expect(await rawFile()).not.toContain(KEY.slice(0, 5));
  });

  it('texts written by any other means are shown without the current key (the file is not rewritten)', async () => {
    const { profiles, store } = env();
    await profiles.ensure();
    const p = await added(profiles);
    await profiles.setKey(p.id, KEY);
    await plant(store, p.id, KEY);
    const v = ok(await profiles.list()).profiles[1]!.profile;
    expect([v.lastTest?.message, v.qualification?.summary]).toEqual(['test said ***', 'eval saw ***']);
    expect(await rawFile()).toContain(KEY);
  });

  it('replacing or clearing the key scrubs the stored texts of the old key before it goes', async () => {
    const { profiles, store } = env();
    await profiles.ensure();
    const p = await added(profiles);
    await profiles.setKey(p.id, KEY);
    await plant(store, p.id, KEY);
    expect((await profiles.setKey(p.id, KEY2)).ok).toBe(true);
    expect(await rawFile()).not.toContain(KEY.slice(0, 12));
    expect((await stored(p.id)).qualification!.summary).toBe('eval saw ***');
    await plant(store, p.id, KEY2);
    expect((await profiles.clearKey(p.id)).ok).toBe(true);
    expect(await rawFile()).not.toContain(KEY2.slice(0, 12));
    expect((await stored(p.id)).qualification!.summary).toBe('eval saw ***');
  });
});

describe('AiProfiles: acceptance, activation, removal, tests (§2.1, G3r B2)', () => {
  it('activate refuses a profile without acceptance for its current origin; acceptance must name that origin', async () => {
    const { profiles } = env();
    await profiles.ensure();
    const p = await added(profiles);
    expect((await profiles.activate(p.id)).ok).toBe(false);
    expect((await profiles.activate('p00000001')).ok).toBe(false); // Claude Code without data-sharing acceptance
    expect((await profiles.acceptPrivacy(p.id, 'https://evil.example.com')).ok).toBe(false);
    expect((await profiles.acceptPrivacy(p.id)).ok).toBe(false);
    expect((await profiles.acceptPrivacy(p.id, 'https://generativelanguage.googleapis.com')).ok).toBe(true);
    const r = await profiles.activate(p.id);
    expect(r.ok && ok(r.view).active).toBe(p.id);
    expect((await profiles.acceptPrivacy('p00000001')).ok).toBe(true);
    const cc = ok(await profiles.list()).profiles[0]!.profile as ClaudeCodeProfile;
    expect([cc.dataSharingAcceptedAt, cc.dataSharingCarriedOver]).toEqual([T0.toISOString(), undefined]);
    expect((await profiles.activate('p00000001')).ok).toBe(true);
    const off = await profiles.activate(null);
    expect(off.ok && ok(off.view).active).toBeNull();
  });

  it('remove deletes the key and turns AI off when the profile was active; the Claude Code profile stays', async () => {
    const { profiles, secrets } = env();
    await profiles.ensure();
    const p = await added(profiles);
    await profiles.setKey(p.id, KEY);
    await profiles.acceptPrivacy(p.id, 'https://generativelanguage.googleapis.com');
    await profiles.activate(p.id);
    const r = await profiles.remove(p.id);
    expect(r.ok && [ok(r.view).active, ok(r.view).profiles.length]).toEqual([null, 1]);
    expect(await secrets.refs('ai:')).toEqual([]);
    expect((await profiles.remove('p00000001')).ok).toBe(false);
  });

  it('records a test result only for the current origin and model of the profile (a stale test or job never marks a changed profile)', async () => {
    const { profiles } = env();
    await profiles.ensure();
    const p = await added(profiles);
    const G = 'https://generativelanguage.googleapis.com';
    await profiles.setKey(p.id, KEY);
    const fp = keyFingerprint(KEY);
    for (const stale of [{ target: { origin: 'https://old.example.com', model: 'gemini-test', keyFingerprint: fp, settings: 'gemini/x-goog-api-key' } }, { target: { origin: G, model: 'gemini-old', keyFingerprint: fp, settings: 'gemini/x-goog-api-key' } }, { target: { origin: G, model: 'gemini-test', keyFingerprint: fp, settings: 'gemini/bearer' } }, {}]) {
      const r = await profiles.recordTest(p.id, { ok: false, message: 'HTTP 401', ...stale });
      expect(!r.ok && r.errors[0]).toBe(TEST_STALE_TEXT);
    }
    expect(ok(await profiles.list()).profiles[1]!.profile.lastTest).toBeUndefined();
    expect((await profiles.recordTest(p.id, { ok: true, message: 'ok', target: { origin: G, model: 'gemini-test', keyFingerprint: fp, settings: 'gemini/x-goog-api-key' } })).ok).toBe(true);
    expect((await profiles.recordTest('p0000ffff', { ok: true, message: 'ok', target: { origin: G, model: 'gemini-test', keyFingerprint: fp, settings: 'gemini/x-goog-api-key' } })).ok).toBe(false);
  });

  it('records a test result only for the key it ran with (UA-11): a replaced, removed or missing key, or a keyless result, is refused', async () => {
    const { profiles } = env();
    await profiles.ensure();
    const p = await added(profiles);
    const G = 'https://generativelanguage.googleapis.com';
    const at = (keyFp: string | null) => ({ ok: true, message: 'ok', target: { origin: G, model: 'gemini-test', keyFingerprint: keyFp, settings: 'gemini/x-goog-api-key' } });
    const refusedWith = async (r: Promise<{ ok: boolean; errors?: string[] }>) => {
      const x = await r;
      return x.ok ? 'recorded' : x.errors?.[0];
    };
    // No key stored yet: nothing can have been tested with it.
    expect(await refusedWith(profiles.recordTest(p.id, at(keyFingerprint(KEY))))).toBe(KEY_CHANGED_TEXT);
    expect(await refusedWith(profiles.recordTest(p.id, at(null)))).toBe(KEY_CHANGED_TEXT);
    await profiles.setKey(p.id, KEY);
    // A test that ran with the key replaced meanwhile, or without one, does not mark the stored key.
    expect(await refusedWith(profiles.recordTest(p.id, at(keyFingerprint('AIzaOlderKey-0123456789'))))).toBe(KEY_CHANGED_TEXT);
    expect(await refusedWith(profiles.recordTest(p.id, at(null)))).toBe(KEY_CHANGED_TEXT);
    expect(ok(await profiles.list()).profiles[1]!.profile.lastTest).toBeUndefined();
    expect(await refusedWith(profiles.recordTest(p.id, at(keyFingerprint(KEY))))).toBe('recorded');
    await profiles.clearKey(p.id);
    expect(await refusedWith(profiles.recordTest(p.id, at(keyFingerprint(KEY))))).toBe(KEY_CHANGED_TEXT);

    // A keyless local server: only a result that sent no key counts.
    const local = await added(profiles, { kind: 'openai-chat', name: 'Local', preset: 'ollama', model: 'llama3' });
    const L = { origin: 'http://localhost:11434', model: 'llama3', settings: 'ollama/none' };
    expect(await refusedWith(profiles.recordTest(local.id, { ok: true, message: 'ok', target: { ...L, keyFingerprint: keyFingerprint(KEY) } }))).toBe(KEY_CHANGED_TEXT);
    expect(await refusedWith(profiles.recordTest(local.id, { ok: true, message: 'ok', target: { ...L, keyFingerprint: null } }))).toBe('recorded');
    // The fingerprint names the key without holding it.
    expect(keyFingerprint(KEY)).toMatch(/^[0-9a-f]{64}$/);
    expect(keyFingerprint(KEY)).not.toContain(KEY.slice(0, 8));
  });

  it("lowers the output limit to the model's own maximum in the same write, never raises it, and not for a refused result (Anthropic, §3.4d)", async () => {
    const { profiles } = env();
    await profiles.ensure();
    const p = await added(profiles, { kind: 'anthropic', name: 'Claude API', preset: 'anthropic', model: 'claude-sonnet-5-6', maxOutputTokens: 32_768 });
    await profiles.setKey(p.id, KEY);
    const A = { origin: 'https://api.anthropic.com', model: 'claude-sonnet-5-6', settings: 'anthropic/x-api-key' };
    const outputLimit = async () => (ok(await profiles.list()).profiles.find((x) => x.profile.id === p.id)!.profile as ApiProfile).maxOutputTokens;
    // Refused (another key): nothing changes.
    expect((await profiles.recordTest(p.id, { ok: true, message: 'ok', target: { ...A, keyFingerprint: keyFingerprint('AIzaOlderKey-0123456789') }, maxOutputCap: 8_192 })).ok).toBe(false);
    expect(await outputLimit()).toBe(32_768);
    for (const [cap, expected] of [[65_536, 32_768], [100, 32_768], [8_192.5, 32_768], [8_192, 8_192], [16_000, 8_192]] as const) {
      expect((await profiles.recordTest(p.id, { ok: true, message: 'ok', target: { ...A, keyFingerprint: keyFingerprint(KEY) }, maxOutputCap: cap })).ok).toBe(true);
      expect(await outputLimit()).toBe(expected);
    }
  });

  it('records test results: origin and model for API profiles, neither for Claude Code; messages cut to 500', async () => {
    const { profiles } = env();
    await profiles.ensure();
    const p = await added(profiles);
    await profiles.setKey(p.id, KEY);
    await profiles.recordTest(p.id, { ok: false, message: 'x'.repeat(600), target: { origin: 'https://generativelanguage.googleapis.com', model: 'gemini-test', keyFingerprint: keyFingerprint(KEY), settings: 'gemini/x-goog-api-key' } });
    await profiles.recordTest('p00000001', { ok: true, message: 'Claude Code ready', target: { origin: 'https://x', model: 'y', keyFingerprint: null, settings: 'x/none' } });
    const v = ok(await profiles.list()).profiles;
    expect(v[1]!.profile.lastTest).toMatchObject({ ok: false, origin: 'https://generativelanguage.googleapis.com', model: 'gemini-test' });
    expect(v[1]!.profile.lastTest!.message.length).toBe(500);
    expect(v[0]!.profile.lastTest).toEqual({ at: T0.toISOString(), ok: true, message: 'Claude Code ready' });
  });
});

describe('aiProfiles schema and helpers', () => {
  it('branches on kind: Claude Code takes no API fields, API kinds need them', () => {
    const wrap = (p: Record<string, unknown>) => ({ schemaVersion: 1, profiles: [p] });
    expect(validateData('aiProfiles', wrap({ id: 'p00000001', name: 'C', kind: 'claude-code', baseUrl: 'https://x' })).ok).toBe(false);
    expect(validateData('aiProfiles', wrap({ id: 'p00000001', name: 'C', kind: 'gemini', dataSharingAcceptedAt: T0.toISOString() })).ok).toBe(false);
    const api = { id: 'p00000001', name: 'G', kind: 'gemini', preset: 'gemini', baseUrl: 'https://x.example.com', model: 'm', authHeader: 'x-goog-api-key', contextTokens: 200000, maxOutputTokens: 1000, requestTimeoutS: 300 };
    expect(validateData('aiProfiles', wrap(api)).ok).toBe(true);
    expect(validateData('aiProfiles', wrap({ ...api, dataSharingAcceptedAt: T0.toISOString() })).ok).toBe(false);
    expect(validateData('aiProfiles', wrap({ ...api, key: 'k' })).ok).toBe(false);
    expect(validateData('aiProfiles', wrap({ ...api, id: 'P1' })).ok).toBe(false);
  });

  it('checks keys, origins and loopback', () => {
    expect(keyProblem('abc')).toBeNull();
    expect(keyProblem('a\tb')).not.toBeNull();
    expect(originOf('https://api.example.com/v1/')).toEqual({ base: 'https://api.example.com/v1', origin: 'https://api.example.com' });
    expect('error' in originOf('ftp://x')).toBe(true);
    expect([isLoopback('http://localhost:11434'), isLoopback('http://127.0.0.1:1234'), isLoopback('https://api.example.com')]).toEqual([true, true, false]);
  });
});
