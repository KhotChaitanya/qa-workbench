import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SchemaVersionGate } from '../schemaVersionGate';
import { SecretStore, type SecretCrypto } from '../secrets/secretStore';
import { AI_PROFILES_FILE, AiProfiles, keyFingerprint, SerialQueue, type SaveInput } from './aiProfiles';
import { AiStatus, NO_PROFILE_TEXT } from './aiStatus';
import { AiUsageLedger } from './aiUsage';
import type { ClaudeStatusView } from './claudeStatus';

const T0 = new Date('2026-12-29T10:00:00Z');
const KEY = 'sk-test-0123456789abcdef';
const A = 'https://a.example.com';

let userData: string;
beforeEach(async () => {
  userData = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-ais-')));
});
afterEach(() => fs.rm(userData, { recursive: true, force: true }));

function claudeView(over: Partial<ClaudeStatusView> = {}): ClaudeStatusView {
  return {
    checkedAt: T0.toISOString(),
    binary: { path: '/usr/local/bin/claude', source: 'path' } as ClaudeStatusView['binary'],
    binaryProblem: null,
    version: '2.1.348',
    versionState: 'ok',
    auth: 'signed-in',
    authMethod: null,
    personal: { exists: false, exclusionVerified: true, accepted: false },
    available: true,
    blockers: [],
    warnings: [],
    min: '2.1.0',
    maxTested: '2.1.348',
    ...over,
  };
}

function env() {
  const store = new FileStore(userData, { gate: new SchemaVersionGate() });
  const crypt = { broken: false };
  const crypto: SecretCrypto = {
    isAvailable: async () => true,
    encrypt: async (plain) => Buffer.from(`x:${plain}`, 'utf8'),
    decrypt: async (blob) => {
      if (crypt.broken) throw new Error('decrypt failed');
      return { value: blob.toString('utf8').slice(2), shouldReEncrypt: false };
    },
  };
  const secrets = new SecretStore(path.join(userData, 'secrets'), crypto);
  const queue = new SerialQueue();
  let n = 0;
  const profiles = new AiProfiles(store, secrets, queue, { now: () => T0, randomId: () => `p${(++n).toString(16).padStart(8, '0')}` });
  const usage = new AiUsageLedger(store, queue, { now: () => T0 });
  const claude = { view: claudeView(), calls: [] as boolean[] };
  const status = new AiStatus(profiles, secrets, { status: async (refresh = false) => (claude.calls.push(refresh), claude.view) }, usage, { now: () => T0 });
  return { store, profiles, usage, status, claude, crypt };
}

async function must<T extends { ok: boolean }>(p: Promise<T>): Promise<T> {
  const r = await p;
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
}

const custom = (over: Partial<Extract<SaveInput, { preset: string }>> = {}): SaveInput => ({ kind: 'openai-chat', name: 'Custom', preset: 'custom', baseUrl: `${A}/v1`, model: 'm1', ...over });

async function readyApi(e: ReturnType<typeof env>) {
  await e.profiles.ensure();
  await must(e.profiles.save(custom()));
  const id = 'p00000002';
  await must(e.profiles.setKey(id, KEY));
  await must(e.profiles.acceptPrivacy(id, A));
  await must(e.profiles.recordTest(id, { ok: true, message: 'ok', target: { origin: A, model: 'm1', keyFingerprint: keyFingerprint(KEY), settings: 'custom/bearer' } }));
  await must(e.profiles.activate(id));
  return id;
}

describe('AiStatus: API profiles (§2.1, §3.8)', () => {
  it('is ready when accepted, keyed and tested for this origin and model; never contains the key', async () => {
    const e = env();
    const id = await readyApi(e);
    const c = await e.status.check();
    expect(c.status).toMatchObject({ ready: true, key: 'ok', blockers: [], profile: { id, kind: 'openai-chat', model: 'm1', host: 'a.example.com' } });
    expect(c.profile?.id).toBe(id);
    expect(c.claude).toBeNull();
    expect(JSON.stringify(c)).not.toContain(KEY);
    expect(e.claude.calls).toEqual([]);
  });

  it('lists blockers in fix order after the address moves: acceptance, key, test', async () => {
    const e = env();
    const id = await readyApi(e);
    await must(e.profiles.save(custom({ id, baseUrl: 'https://b.example.com/v1' })));
    const s = await e.status.status();
    expect(s.ready).toBe(false);
    expect(s.key).toBe('missing');
    expect(s.blockers).toHaveLength(3);
    expect(s.blockers[0]).toMatch(/^Accept .* sent to https:\/\/b\.example\.com/);
    expect(s.blockers[1]).toMatch(/Enter the API key of "Custom"/);
    expect(s.blockers[2]).toMatch(/Test the connection of "Custom" \(m1 at b\.example\.com\)/);
  });

  it('asks for a new test when the model changed or the last test failed', async () => {
    const e = env();
    const id = await readyApi(e);
    await must(e.profiles.save(custom({ id, model: 'm2' })));
    expect((await e.status.status()).blockers).toEqual([expect.stringMatching(/Test the connection of "Custom" \(m2 at a\.example\.com\)/)]);
    // recordTest refuses a result for another address (UA-08a), so put one into the file: it must not count.
    const f = JSON.parse(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')) as { profiles: Record<string, unknown>[] };
    f.profiles[1]!.lastTest = { at: T0.toISOString(), ok: true, message: 'ok', origin: 'https://elsewhere.example.com', model: 'm2' };
    await e.store.writeAtomic(AI_PROFILES_FILE, JSON.stringify(f));
    expect((await e.status.status()).blockers).toEqual([expect.stringMatching(/Test the connection of "Custom"/)]);
    await must(e.profiles.recordTest(id, { ok: false, message: 'HTTP 401: invalid key.', target: { origin: A, model: 'm2', keyFingerprint: keyFingerprint(KEY), settings: 'custom/bearer' } }));
    expect((await e.status.status()).blockers).toEqual([expect.stringMatching(/last connection test of "Custom" failed: HTTP 401: invalid key\. Fix it/)]);
  });

  it('shows a failed test message without the key, even when it was stored unscrubbed (UA-10)', async () => {
    const e = env();
    await readyApi(e);
    const f = JSON.parse(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')) as { profiles: Record<string, unknown>[] };
    f.profiles[1]!.lastTest = { at: T0.toISOString(), ok: false, message: `HTTP 401: ${KEY} is not valid.`, origin: A, model: 'm1' };
    await e.store.writeAtomic(AI_PROFILES_FILE, JSON.stringify(f));
    const s = await e.status.status();
    expect(s.blockers).toEqual(['The last connection test of "Custom" failed: HTTP 401: *** is not valid. Fix it and test again.']);
    expect(JSON.stringify(s)).not.toContain(KEY.slice(0, 8));
  });

  it('reports a key that can no longer be decrypted', async () => {
    const e = env();
    await readyApi(e);
    e.crypt.broken = true;
    const s = await e.status.status();
    expect([s.ready, s.key]).toEqual([false, 'unreadable']);
    expect(s.blockers[0]).toMatch(/cannot be used: it can no longer be decrypted/);
  });

  it('needs no key for a loopback server without authentication', async () => {
    const e = env();
    await e.profiles.ensure();
    await must(e.profiles.save({ kind: 'openai-chat', name: 'Local', preset: 'ollama', model: 'llama3' }));
    await must(e.profiles.acceptPrivacy('p00000002', 'http://localhost:11434'));
    await must(e.profiles.recordTest('p00000002', { ok: true, message: 'ok', target: { origin: 'http://localhost:11434', model: 'llama3', keyFingerprint: null, settings: 'ollama/none' } }));
    await must(e.profiles.activate('p00000002'));
    expect(await e.status.status()).toMatchObject({ ready: true, key: 'not-needed', blockers: [] });
  });

  it('warns (without blocking) for no qualification, an untested provider type and a reached daily cap; shows the last quota', async () => {
    const e = env();
    const id = await readyApi(e);
    let s = await e.status.status();
    expect(s.warnings).toEqual([expect.stringMatching(/m1 has not passed the qualification check/)]);
    expect(s.capReached).toBe(false);
    await must(e.profiles.save(custom({ id, dailyTokenCap: 10_000 })));
    await e.usage.record(id, { input: 4000, cachedInput: 5000, cacheWrite: 0, output: 1000 });
    await e.usage.recordQuota(id, null);
    s = await e.status.status();
    expect(s.ready).toBe(true);
    expect(s.warnings[1]).toMatch(/daily token cap of "Custom" is reached \(10000 tokens\)/);
    expect(s.capReached).toBe(true); // UA-12: the top bar shows AI as paused
    expect(s.lastQuota).toEqual({ at: T0.toISOString(), resetsAt: null });

    const f = JSON.parse(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')) as { profiles: Record<string, unknown>[] };
    f.profiles[1]!.qualification = { at: T0.toISOString(), model: 'm1', evalVersion: 1, passed: true, summary: 'ok' };
    await e.store.writeAtomic(AI_PROFILES_FILE, JSON.stringify(f));
    expect((await e.status.status()).warnings).toEqual([expect.stringMatching(/daily token cap/)]);

    await must(e.profiles.save({ kind: 'anthropic', name: 'Claude API', preset: 'anthropic', model: 'claude-sonnet-5-6' }));
    await must(e.profiles.setKey('p00000003', KEY));
    await must(e.profiles.acceptPrivacy('p00000003', 'https://api.anthropic.com'));
    await must(e.profiles.recordTest('p00000003', { ok: true, message: 'ok', target: { origin: 'https://api.anthropic.com', model: 'claude-sonnet-5-6', keyFingerprint: keyFingerprint(KEY), settings: 'anthropic/x-api-key' } }));
    await must(e.profiles.activate('p00000003'));
    expect((await e.status.status()).warnings).toEqual([expect.stringMatching(/qualification/), expect.stringMatching(/untested/)]);
  });
});

describe('AiStatus: Claude Code, none, damaged', () => {
  it('delegates to ClaudeStatus (passing refresh through) and adds the data-sharing acceptance', async () => {
    const e = env();
    await fs.writeFile(path.join(userData, 'ai.json'), '{"schemaVersion":1}');
    await e.profiles.ensure(); // upgrade: Claude Code active, acceptance carried over
    let c = await e.status.check(true);
    expect(c.status).toMatchObject({ ready: true, key: 'not-needed', profile: { kind: 'claude-code', model: null, host: null } });
    expect(c.claude).toBe(e.claude.view);
    expect(e.claude.calls).toEqual([true]);

    e.claude.view = claudeView({ available: false, blockers: ['Sign in to Claude Code.'], warnings: ['newer than tested'] });
    const f = JSON.parse(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')) as { profiles: Record<string, unknown>[] };
    delete f.profiles[0]!.dataSharingAcceptedAt;
    delete f.profiles[0]!.dataSharingCarriedOver;
    await e.store.writeAtomic(AI_PROFILES_FILE, JSON.stringify(f));
    c = await e.status.check();
    expect(c.status.ready).toBe(false);
    expect(c.status.blockers).toEqual([expect.stringMatching(/^Accept .* Anthropic through Claude Code/), 'Sign in to Claude Code.']);
    expect(c.status.warnings).toEqual(['newer than tested']);
  });

  it('is not ready without an active profile or with a damaged file', async () => {
    const e = env();
    await e.profiles.ensure();
    expect(await e.status.check()).toMatchObject({ status: { ready: false, blockers: [NO_PROFILE_TEXT], profile: null }, profile: null });
    await fs.writeFile(path.join(userData, AI_PROFILES_FILE), '{bad');
    const s = await e.status.status();
    expect(s.ready).toBe(false);
    expect(s.blockers[0]).toMatch(/Reset AI settings/);
    expect(e.claude.calls).toEqual([]);
  });
});
