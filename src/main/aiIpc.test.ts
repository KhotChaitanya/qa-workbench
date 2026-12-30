// UA-10, UA-11: the ai.* IPC channels through the real registerIpc and handle() (sender check, request
// schema), with the real AI services behind them (Test connection on a replayed provider answer). Every response must match its contract exactly (no field
// beyond the schema) and never hold the API key or an 8-character piece of it.
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
  dialog: { canceled: true, filePaths: [] as string[] },
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => {
      electron.handlers.set(channel, fn);
    },
  },
  app: { getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showOpenDialog: async () => electron.dialog },
  shell: { openExternal: async () => undefined },
}));
// The native module is built for Electron; ipc.ts only uses it for app.info.
vi.mock('better-sqlite3', () => ({ default: class {} }));

import { CHANNELS, type Channel } from '../shared/channels';
import { ipcSchemas, type IpcRequest, type IpcResponse } from '../shared/ipc';
import { AI_PROFILES_FILE, AiProfiles, keyFingerprint, PROFILE_PRESETS, SerialQueue, type ApiProfile } from './core/ai/aiProfiles';
import { ANTHROPIC_PRESET } from './core/ai/engine/anthropic';
import { GEMINI_PRESET } from './core/ai/engine/gemini';
import { AiStatus } from './core/ai/aiStatus';
import { AiUsageLedger } from './core/ai/aiUsage';
import { ClaudeStatus, type ExecFn } from './core/ai/claudeStatus';
import { ConnectionTest } from './core/ai/connectionTest';
import { createReplayFetch, parseRecording } from './core/ai/engine/recording';
import { FileStore } from './core/fileStore';
import { SchemaVersionGate } from './core/schemaVersionGate';
import { SecretStore, type SecretCrypto } from './core/secrets/secretStore';
import { registerIpc, type Services } from './ipc';

const T0 = new Date('2026-12-29T10:00:00Z');
const KEY = 'AIzaSyQ7xK2mWv9TzP4nB8cR1dL6hJ3fG5sE0';
const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const TRUSTED = { senderFrame: { url: 'app://qawb/index.html', parent: null } };
const AI_CHANNELS = CHANNELS.filter((c) => c.startsWith('ai.'));

/** The first 8-character piece of the key found in the text (the scrubber's unit), or null. */
function keyPiece(text: string): string | null {
  for (let i = 0; i + 8 <= KEY.length; i++) if (text.includes(KEY.slice(i, i + 8))) return KEY.slice(i, i + 8);
  return null;
}

let tmp: string;
let userData: string;
let home: string;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-aiipc-')));
  userData = path.join(tmp, 'userData');
  home = path.join(tmp, 'home');
  await fs.mkdir(userData);
  await fs.mkdir(home);
  electron.handlers.clear();
  electron.dialog = { canceled: true, filePaths: [] };
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

async function env() {
  const store = new FileStore(userData, { gate: new SchemaVersionGate() });
  const crypt = { availability: [] as boolean[] };
  const crypto: SecretCrypto = {
    isAvailable: async () => crypt.availability.shift() ?? true,
    encrypt: async (plain) => Buffer.from(`x:${plain}`, 'utf8'),
    decrypt: async (blob) => ({ value: blob.toString('utf8').slice(2), shouldReEncrypt: false }),
  };
  const secrets = new SecretStore(path.join(userData, 'secrets'), crypto);
  const queue = new SerialQueue();
  let n = 0;
  const profiles = new AiProfiles(store, secrets, queue, { now: () => T0, randomId: () => `p${(++n).toString(16).padStart(8, '0')}` });
  const usage = new AiUsageLedger(store, queue, { now: () => T0 });
  // A fake claude program in a scratch HOME, found first by discovery; the CLI answers are faked too.
  const bin = path.join(home, '.local', 'bin', 'claude');
  await fs.mkdir(path.dirname(bin), { recursive: true });
  await fs.writeFile(bin, '#!/bin/sh\n');
  await fs.chmod(bin, 0o755);
  const exec: ExecFn = async (_file, args) =>
    args[0] === '--version' ? { code: 0, stdout: '2.1.348 (Claude Code)\n' } : { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.test' }) };
  const claudeCode = new ClaudeStatus(store, { platform: 'darwin', home, env: { PATH: '/usr/bin:/bin', HOME: home }, exec, now: () => T0 });
  const status = new AiStatus(profiles, secrets, claudeCode, usage, { now: () => T0 });
  // Test connection answers from a hand-written fixture; no provider is called.
  const pingOk = parseRecording(JSON.parse(await fs.readFile(path.join(__dirname, 'core', 'ai', 'engine', '__fixtures__', 'gemini', 'ping-ok.json'), 'utf8')));
  const replay = createReplayFetch([pingOk]);
  const test = new ConnectionTest({ profiles, secrets, usage, claude: claudeCode, fetch: replay.fetch, userAgent: 'QA-Workbench/test', now: () => T0.getTime() });
  await profiles.ensure();
  // Only the AI services are given; the other handlers are registered but never called here.
  registerIpc(undefined, { ai: { profiles, status, claudeCode, test } } as unknown as Services);
  return { store, secrets, profiles, usage, crypt, bin, replay };
}

const called = new Set<Channel>();
beforeEach(() => called.clear());

/** Calls a registered handler as Electron would; checks the exact contract and that no key piece is in the response. */
async function call<C extends Channel>(channel: C, payload: IpcRequest<C> | Record<string, unknown>, event: unknown = TRUSTED): Promise<IpcResponse<C>> {
  const fn = electron.handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  const raw = await fn(event, payload);
  called.add(channel);
  expect(ipcSchemas[channel].response.parse(raw), `${channel}: exactly the contract`).toStrictEqual(raw);
  expect(keyPiece(JSON.stringify(raw)), `${channel}: no piece of the key`).toBeNull();
  return raw as IpcResponse<C>;
}

/** A refused call (request schema or sender check): its error text never holds a piece of the key. */
async function refused(channel: Channel, payload: unknown, event: unknown = TRUSTED): Promise<string> {
  const fn = electron.handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  const e: unknown = await fn(event, payload).then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, `${channel} should be refused`).toBeInstanceOf(Error);
  const text = `${(e as Error).message} ${String((e as Error).stack)}`;
  expect(keyPiece(text)).toBeNull();
  return (e as Error).message;
}

function ok<T>(r: { ok: true; view: T } | { ok: false; errors: string[] }): T {
  if (!r.ok) throw new Error(r.errors.join(' '));
  return r.view;
}
type ProfilesDto = IpcResponse<'ai.profiles.list'>;
function profileOf(v: ProfilesDto, id: string) {
  if (v.state !== 'ok') throw new Error(v.problem);
  const p = v.profiles.find((x) => x.id === id);
  if (!p) throw new Error(`no profile ${id}`);
  return p;
}

describe('IPC registration', () => {
  it('registers every allow-listed channel with handle(), and nothing else', async () => {
    await env();
    expect([...electron.handlers.keys()].sort()).toEqual([...CHANNELS].sort());
  });
});

describe('ai.* IPC (UA-10, Universal AI §3.8)', () => {
  it('a full round over every ai.* channel: exact contract, and the key never comes back', async () => {
    const e = await env();
    const listed = await call('ai.profiles.list', {});
    if (listed.state !== 'ok') throw new Error('damaged');
    const claudeId = listed.profiles[0]?.id ?? '';
    expect(listed).toEqual({
      state: 'ok',
      active: null,
      profiles: [{ id: claudeId, name: 'Claude Code', kind: 'claude-code', active: false, dataSharingAcceptedAt: null, dataSharingCarriedOver: false, lastTest: null, qualification: null }],
    });

    // The add-profile form's presets (UA-12): every preset of the store, field by field; Anthropic suggests its models and is "untested".
    const presets = await call('ai.profiles.presets', {});
    expect(presets.presets.map((p) => `${p.kind}/${p.id}`)).toEqual(PROFILE_PRESETS.map((p) => `${p.kind}/${p.id}`));
    expect(presets.presets.find((p) => p.kind === 'gemini')).toEqual({
      kind: 'gemini', id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com', authHeaders: ['x-goog-api-key'], tokenField: null,
      contextTokens: GEMINI_PRESET.contextTokens, maxOutputCap: 65_536, requestTimeoutS: 300, effort: true, help: GEMINI_PRESET.help, models: [], defaultModel: null, untested: false,
    });
    expect(presets.presets.find((p) => p.kind === 'anthropic' && p.id === 'anthropic')).toMatchObject({ models: [...ANTHROPIC_PRESET.models], defaultModel: ANTHROPIC_PRESET.model, untested: true, authHeaders: ['x-api-key'] });
    expect(presets.presets.find((p) => p.kind === 'anthropic' && p.id === 'custom')).toMatchObject({ baseUrl: '', models: [], defaultModel: null, untested: true });
    expect(presets.presets.find((p) => p.id === 'ollama')).toMatchObject({ kind: 'openai-chat', authHeaders: ['none', 'bearer'], untested: false });

    // An API profile: saved, keyed (write-only), accepted for its origin, active.
    let v = ok(await call('ai.profiles.save', { kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' }));
    const id = v.state === 'ok' ? (v.profiles.find((p) => p.kind === 'gemini')?.id ?? '') : '';
    expect(profileOf(v, id)).toMatchObject({ kind: 'gemini', origin: GEMINI_ORIGIN, key: 'missing', privacyAccepted: false, active: false, tokenField: null, reasoningEffort: null, dailyTokenCap: null });
    v = ok(await call('ai.profiles.setKey', { id, key: KEY }));
    expect(profileOf(v, id)).toMatchObject({ key: 'ok', keyProblem: null });
    v = ok(await call('ai.profiles.acceptPrivacy', { id, origin: GEMINI_ORIGIN }));
    expect(profileOf(v, id)).toMatchObject({ privacyAccepted: true });
    v = ok(await call('ai.profiles.activate', { id }));
    expect(v).toMatchObject({ active: id });

    let st = await call('ai.status', { refresh: false });
    expect(st).toMatchObject({ ready: false, key: 'ok', profile: { id, name: 'Gemini', kind: 'gemini', model: 'gemini-test', host: 'generativelanguage.googleapis.com' }, lastQuota: null });
    expect(st.blockers).toEqual(['Test the connection of "Gemini" (gemini-test at generativelanguage.googleapis.com) in Settings.']);

    // Test connection (UA-11): one ping on the profile's adapter; a pass clears the test blocker.
    const tested = await call('ai.profiles.test', { id });
    if (!tested.ok) throw new Error(tested.errors.join(' '));
    expect(tested.report).toEqual({
      passed: true,
      message: 'Connection works: generativelanguage.googleapis.com accepted the key and gemini-test-001 called the test tool (0.0 s).',
      steps: { reachable: 'ok', authenticated: 'ok', modelFound: 'ok', toolCalling: 'ok' },
      answeredBy: 'gemini-test-001',
      modelLimits: null,
      durationMs: 0,
    });
    expect(tested.notSaved).toBeNull();
    expect(profileOf(tested.view, id).lastTest).toEqual({ at: T0.toISOString(), ok: true, message: tested.report.message, origin: GEMINI_ORIGIN, model: 'gemini-test' });
    expect(e.replay.calls.map((c) => [c.method, c.url, c.headers['x-goog-api-key'] === KEY])).toEqual([['POST', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent', true]]);
    st = await call('ai.status', { refresh: false });
    expect(st).toMatchObject({ ready: true, blockers: [] });

    // A provider that echoed the key, recorded by a caller that did not scrub it: still never shown.
    await e.profiles.recordTest(id, { ok: false, message: `API key ${KEY} not valid (key ends ${KEY.slice(-12)})`, target: { origin: GEMINI_ORIGIN, model: 'gemini-test', keyFingerprint: keyFingerprint(KEY), settings: 'gemini/x-goog-api-key' } });
    const file = JSON.parse(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')) as { profiles: ApiProfile[] };
    const stored = file.profiles.find((p) => p.id === id);
    if (stored) stored.qualification = { at: T0.toISOString(), model: 'gemini-test', evalVersion: 1, passed: false, summary: `weak; it printed ${KEY.slice(3, 20)}` };
    await fs.writeFile(path.join(userData, AI_PROFILES_FILE), JSON.stringify(file));
    await e.usage.recordQuota(id, Date.parse('2026-12-30T00:00:00Z'));
    st = await call('ai.status', { refresh: false });
    expect(st.blockers).toEqual(['The last connection test of "Gemini" failed: API key *** not valid (key ends ***) Fix it and test again.']);
    expect(st.lastQuota).toEqual({ at: T0.toISOString(), resetsAt: '2026-12-30T00:00:00.000Z' });
    const shown = profileOf(await call('ai.profiles.list', {}), id);
    expect(shown.lastTest).toEqual({ at: T0.toISOString(), ok: false, message: 'API key *** not valid (key ends ***)', origin: GEMINI_ORIGIN, model: 'gemini-test' });
    expect(shown.qualification).toMatchObject({ summary: 'weak; it printed ***' });

    // Editing keeps the key (same origin); the response holds only its state.
    v = ok(await call('ai.profiles.save', { id, kind: 'gemini', name: 'Gemini 2', preset: 'gemini', model: 'gemini-test', reasoningEffort: 'low', dailyTokenCap: 50_000 }));
    expect(profileOf(v, id)).toMatchObject({ name: 'Gemini 2', key: 'ok', reasoningEffort: 'low', dailyTokenCap: 50_000, privacyAccepted: true });
    // The daily cap (UA-12): ai.status says it is reached, so the top bar can show AI as paused.
    expect((await call('ai.status', { refresh: false })).capReached).toBe(false);
    await e.usage.record(id, { input: 40_000, cachedInput: 0, cacheWrite: 0, output: 10_000 });
    st = await call('ai.status', { refresh: false });
    expect(st.capReached).toBe(true);
    // The test ping above also counted its tokens, so the total is a little over 50 000.
    expect(st.warnings).toContainEqual(expect.stringMatching(/^The daily token cap of "Gemini 2" is reached \(5\d{4} tokens\); AI jobs wait until midnight\.$/));

    // The Claude Code card: today's shape; the program chooser and the personal-instructions switch keep it.
    const card = await call('ai.claudeCode.status', { refresh: true });
    expect(card).toMatchObject({ binary: { path: e.bin, source: 'install' }, version: '2.1.348', auth: 'signed-in', authMethod: 'claude.ai', available: true });
    expect(JSON.stringify(card)).not.toContain('someone@example.test');
    expect(await call('ai.chooseBinary', { auto: false })).toEqual({ ok: false, cancelled: true, error: null });
    electron.dialog = { canceled: false, filePaths: [e.bin] };
    expect(await call('ai.chooseBinary', { auto: false })).toMatchObject({ ok: true, status: { binary: { path: e.bin, source: 'settings' } } });
    expect(await call('ai.chooseBinary', { auto: true })).toMatchObject({ ok: true, status: { binary: { source: 'install' } } });
    expect(await call('ai.setPersonalInstructions', { accepted: true })).toMatchObject({ personal: { accepted: true } });
    // Test connection of Claude Code is a status refresh: no steps, model or limits, and no account e-mail.
    const cc = await call('ai.profiles.test', { id: claudeId });
    expect(cc).toMatchObject({ ok: true, notSaved: null, report: { passed: true, message: 'Claude Code 2.1.348 is installed and signed in.', steps: null, answeredBy: null, modelLimits: null } });
    expect(JSON.stringify(cc)).not.toContain('someone@example.test');

    // Claude Code switched on by id (G3r M7): no model, host or key.
    v = ok(await call('ai.profiles.acceptPrivacy', { id: claudeId }));
    expect(profileOf(v, claudeId)).toMatchObject({ dataSharingAcceptedAt: T0.toISOString(), dataSharingCarriedOver: false });
    ok(await call('ai.profiles.activate', { id: claudeId }));
    st = await call('ai.status', { refresh: false });
    expect(st).toMatchObject({ ready: true, key: 'not-needed', profile: { id: claudeId, kind: 'claude-code', model: null, host: null }, blockers: [], lastQuota: null, capReached: false });

    v = ok(await call('ai.profiles.clearKey', { id }));
    expect(profileOf(v, id)).toMatchObject({ key: 'missing' });
    ok(await call('ai.profiles.setKey', { id, key: KEY }));
    v = ok(await call('ai.profiles.remove', { id }));
    expect(v.state === 'ok' && v.profiles.map((p) => p.id)).toEqual([claudeId]);
    expect(await e.secrets.refs('ai:')).toEqual([]);
    v = ok(await call('ai.profiles.activate', { id: null }));
    expect(v).toMatchObject({ active: null });
    const reset = await call('ai.profiles.reset', {});
    expect(reset.state === 'ok' && reset.profiles).toMatchObject([{ kind: 'claude-code', active: false, dataSharingAcceptedAt: null }]);

    // Every ai.* channel was called (a new one must be added to this round).
    expect([...called].sort()).toEqual([...AI_CHANNELS].sort());
  });

  it('refuses a key sent with profile fields, an oversized or malformed key request, and an untrusted sender, without echoing the key', async () => {
    const e = await env();
    const v = ok(await call('ai.profiles.save', { kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' }));
    const id = v.state === 'ok' ? (v.profiles.find((p) => p.kind === 'gemini')?.id ?? '') : '';

    await refused('ai.profiles.save', { id, kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test', key: KEY });
    await refused('ai.profiles.save', { kind: 'claude-code', name: 'Claude', apiKey: KEY });
    await refused('ai.profiles.setKey', { id, key: KEY.repeat(300).slice(0, 8193) });
    await refused('ai.profiles.setKey', { id, key: KEY, note: KEY });
    await refused('ai.profiles.setKey', { id: 'not-an-id', key: KEY });
    await refused('ai.profiles.setKey', { id, key: 42 });
    expect(await refused('ai.profiles.setKey', { id, key: KEY }, { senderFrame: { url: 'https://evil.example/', parent: null } })).toMatch(/untrusted sender/);
    expect(await refused('ai.profiles.setKey', { id, key: KEY }, { senderFrame: { url: 'app://qawb/index.html', parent: {} } })).toMatch(/untrusted sender/);
    expect(await refused('ai.profiles.list', {}, { senderFrame: null })).toMatch(/untrusted sender/);
    await refused('ai.profiles.test', { id: 'not-an-id' });
    await refused('ai.profiles.test', { id, key: KEY });
    expect(await refused('ai.profiles.test', { id }, { senderFrame: { url: 'https://evil.example/', parent: null } })).toMatch(/untrusted sender/);
    expect(await e.secrets.refs('ai:')).toEqual([]);

    // Refused in the main process with a plain text, never the key.
    expect(await call('ai.profiles.setKey', { id, key: `${KEY} trailing words` })).toEqual({ ok: false, errors: ['The API key must be one line without spaces (paste it as the provider shows it).'] });
    const listed = await call('ai.profiles.list', {});
    const claudeId = listed.state === 'ok' ? (listed.profiles.find((p) => p.kind === 'claude-code')?.id ?? '') : '';
    expect(await call('ai.profiles.setKey', { id: claudeId, key: KEY })).toEqual({ ok: false, errors: ['Claude Code uses its own sign-in, not an API key.'] });
    // Secure storage gone between the check and the write: a plain refusal, not an IPC error.
    e.crypt.availability = [true, false];
    expect(await call('ai.profiles.setKey', { id, key: KEY })).toEqual({ ok: false, errors: ['Secure storage is not available on this computer, so secrets cannot be saved.'] });
    expect(await e.secrets.refs('ai:')).toEqual([]);
    // Activation and acceptance rules hold over IPC (§2.1, G3r B2).
    expect(await call('ai.profiles.activate', { id })).toEqual({ ok: false, errors: [`First accept that documents, release notes and source are sent to ${GEMINI_ORIGIN}.`] });
    expect(await call('ai.profiles.acceptPrivacy', { id, origin: 'https://other.example.com' })).toEqual({ ok: false, errors: ['The provider address changed. Review where the data goes, then accept again.'] });
    expect(await call('ai.profiles.acceptPrivacy', { id })).toEqual({ ok: false, errors: ['The provider address changed. Review where the data goes, then accept again.'] });
    expect(await call('ai.profiles.activate', { id: claudeId })).toEqual({ ok: false, errors: ['First accept that documents, release notes and source are sent to Anthropic through Claude Code.'] });
    // Test connection cannot run without a key or for a profile that is gone; nothing is sent.
    expect(await call('ai.profiles.test', { id })).toEqual({ ok: false, errors: ['Enter the API key of "Gemini" first.'] });
    expect(await call('ai.profiles.test', { id: 'p0000ffff' })).toEqual({ ok: false, errors: ['This AI profile no longer exists.'] });
    expect(e.replay.calls).toEqual([]);
  });

  it('a damaged settings file: listed as damaged, AI off, changes refused, Reset recreates Claude Code inactive and deletes the AI keys', async () => {
    const e = await env();
    const v = ok(await call('ai.profiles.save', { kind: 'gemini', name: 'Gemini', preset: 'gemini', model: 'gemini-test' }));
    const id = v.state === 'ok' ? (v.profiles.find((p) => p.kind === 'gemini')?.id ?? '') : '';
    ok(await call('ai.profiles.setKey', { id, key: KEY }));
    await fs.writeFile(path.join(userData, AI_PROFILES_FILE), '{ not json');

    const listed = await call('ai.profiles.list', {});
    expect(listed.state).toBe('damaged');
    const problem = listed.state === 'damaged' ? listed.problem : '';
    expect(problem).toMatch(/^AI settings \(ai-profiles\.json\) are damaged \(not valid JSON: .*\)\. AI is off until you use Reset AI settings\.$/);
    expect(await call('ai.status', { refresh: false })).toMatchObject({ ready: false, profile: null, blockers: [problem] });
    expect(await call('ai.profiles.save', { kind: 'claude-code', name: 'Claude' })).toEqual({ ok: false, errors: [problem] });
    expect(await fs.readFile(path.join(userData, AI_PROFILES_FILE), 'utf8')).toBe('{ not json');

    const reset = await call('ai.profiles.reset', {});
    expect(reset).toMatchObject({ state: 'ok', active: null, profiles: [{ kind: 'claude-code', name: 'Claude Code', active: false, dataSharingAcceptedAt: null }] });
    expect(await e.secrets.refs('ai:')).toEqual([]);
  });

  it('save refuses a base URL that is too long once normalised, with a plain text', async () => {
    await env();
    // 123 characters as typed; each é becomes %C3%A9, so 623 once normalised.
    const long = `https://gw.example.com/${'é'.repeat(100)}`;
    expect(await call('ai.profiles.save', { kind: 'openai-chat', name: 'GW', preset: 'custom', baseUrl: long, model: 'm1' })).toEqual({ ok: false, errors: ['The base URL must be at most 500 characters.'] });
  });
});
