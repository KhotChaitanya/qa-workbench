import { describe, expect, it } from 'vitest';
import { ipcSchemas } from '../../shared/ipc';
import { duration, editForm, formDefaults, grouped, newForm, saveRequest, sharingText, stepRows, switchPreset, topBarText, type ApiProfileDto, type Preset } from './aiForm';

const base = { tokenField: null, contextTokens: 128_000, maxOutputCap: 128_000, requestTimeoutS: 300, effort: true, help: 'h', models: [] as string[], defaultModel: null, untested: false };
const OPENAI: Preset = { ...base, kind: 'openai-chat', id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', authHeaders: ['bearer', 'api-key', 'none'], tokenField: 'max_completion_tokens' };
const CUSTOM: Preset = { ...base, kind: 'openai-chat', id: 'custom', label: 'Custom (OpenAI-compatible)', baseUrl: '', authHeaders: ['bearer', 'api-key', 'none'], tokenField: 'max_tokens' };
const OLLAMA: Preset = { ...base, kind: 'openai-chat', id: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', authHeaders: ['none', 'bearer'], tokenField: 'max_tokens', contextTokens: 32_768, effort: false };
const ANTHROPIC: Preset = {
  ...base, kind: 'anthropic', id: 'anthropic', label: 'Anthropic (Claude API)', baseUrl: 'https://api.anthropic.com', authHeaders: ['x-api-key'], contextTokens: 200_000, maxOutputCap: 32_768, requestTimeoutS: 600,
  models: ['claude-opus-5-6', 'claude-sonnet-5-6'], defaultModel: 'claude-sonnet-5-6', untested: true,
};
const parseSave = (req: unknown) => ipcSchemas['ai.profiles.save'].request.parse(req);

const STORED: ApiProfileDto = {
  id: 'p00000002', name: 'Work OpenAI', kind: 'openai-chat', active: true, preset: 'openai', baseUrl: 'https://api.openai.com/v1', origin: 'https://api.openai.com', model: 'gpt-test',
  authHeader: 'bearer', tokenField: 'max_completion_tokens', contextTokens: 128_000, maxOutputTokens: 32_768, reasoningEffort: 'low', requestTimeoutS: 300, dailyTokenCap: 50_000,
  privacyAccepted: true, key: 'ok', keyProblem: null, lastTest: null, qualification: null,
};

describe('AI provider form (UA-12)', () => {
  it('a new profile starts from its preset: label, address, first key header, suggested model; numbers left to the defaults', () => {
    const f = newForm(ANTHROPIC);
    expect(f).toEqual({
      id: null, kind: 'anthropic', preset: 'anthropic', name: 'Anthropic (Claude API)', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-6', authHeader: 'x-api-key',
      tokenField: '', contextTokens: '', maxOutputTokens: '', requestTimeoutS: '', dailyTokenCap: '', reasoningEffort: '',
    });
    const r = saveRequest(f, ANTHROPIC);
    expect(r).toEqual({ ok: true, req: { kind: 'anthropic', name: 'Anthropic (Claude API)', preset: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-6', authHeader: 'x-api-key', dailyTokenCap: null, reasoningEffort: null } });
    expect(r.ok && parseSave(r.req)).toBeTruthy();
  });

  it('editing sends the stored values back with the id, and never a key field (the strict request schema accepts it)', () => {
    const f = editForm(STORED);
    const r = saveRequest(f, OPENAI);
    if (!r.ok) throw new Error(r.errors.join(' '));
    expect(r.req).toEqual({
      id: 'p00000002', kind: 'openai-chat', name: 'Work OpenAI', preset: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-test', authHeader: 'bearer', tokenField: 'max_completion_tokens',
      contextTokens: 128_000, maxOutputTokens: 32_768, requestTimeoutS: 300, dailyTokenCap: 50_000, reasoningEffort: 'low',
    });
    expect(parseSave(r.req)).toEqual(r.req);
    expect(Object.keys(r.req).some((k) => /key$/i.test(k) && k !== 'authHeader')).toBe(false);
  });

  it('number fields: empty means default (cap: off), grouping characters are accepted, anything else is named', () => {
    const f = { ...newForm(OLLAMA), model: ' llama3 ', contextTokens: '32 768', maxOutputTokens: '8,192', requestTimeoutS: '', dailyTokenCap: '1_000_000' };
    const r = saveRequest(f, OLLAMA);
    expect(r).toEqual({
      ok: true,
      req: { kind: 'openai-chat', name: 'Ollama', preset: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'llama3', authHeader: 'none', tokenField: 'max_tokens', contextTokens: 32_768, maxOutputTokens: 8192, dailyTokenCap: 1_000_000 },
    });
    expect(saveRequest({ ...f, contextTokens: '32k', requestTimeoutS: '1.5', dailyTokenCap: '-5' }, OLLAMA)).toEqual({
      ok: false,
      errors: ['Context size: enter a whole number.', 'Request timeout: enter a whole number.', 'Daily token cap: enter a whole number.'],
    });
    expect(saveRequest({ ...f, maxOutputTokens: '9'.repeat(20) }, OLLAMA)).toEqual({ ok: false, errors: ['Output limit: enter a whole number.'] });
  });

  it('a reasoning effort is sent only for presets that take one; the token field only for Chat Completions', () => {
    const ollama = saveRequest({ ...newForm(OLLAMA), model: 'm', reasoningEffort: 'high' }, OLLAMA);
    expect(ollama.ok && 'reasoningEffort' in ollama.req).toBe(false);
    const anthropic = saveRequest({ ...newForm(ANTHROPIC), reasoningEffort: 'high', tokenField: 'max_tokens' }, ANTHROPIC);
    expect(anthropic.ok && anthropic.req).toMatchObject({ reasoningEffort: 'high' });
    expect(anthropic.ok && 'tokenField' in anthropic.req).toBe(false);
  });

  it('switching the preset of a new profile starts again but keeps a typed name; an existing profile keeps its own settings', () => {
    const typed = { ...newForm(OPENAI), name: 'Team gateway', model: 'gpt-x' };
    expect(switchPreset(typed, OPENAI, CUSTOM)).toMatchObject({ name: 'Team gateway', preset: 'custom', baseUrl: '', model: '', tokenField: 'max_tokens' });
    expect(switchPreset(newForm(OPENAI), OPENAI, OLLAMA)).toMatchObject({ name: 'Ollama', authHeader: 'none', baseUrl: 'http://localhost:11434/v1' });

    const stored = editForm(STORED);
    const moved = switchPreset(stored, OPENAI, CUSTOM);
    // The address only came from the old preset, so it follows the new one; the rest stays.
    expect(moved).toMatchObject({ id: 'p00000002', kind: 'openai-chat', preset: 'custom', baseUrl: '', model: 'gpt-test', authHeader: 'bearer', reasoningEffort: 'low' });
    const own = switchPreset({ ...stored, baseUrl: 'https://gw.example.test/v1' }, OPENAI, OLLAMA);
    expect(own).toMatchObject({ baseUrl: 'https://gw.example.test/v1', authHeader: 'bearer', reasoningEffort: '' });
    // A key header the new preset does not offer falls back to the preset's first one.
    expect(switchPreset({ ...stored, authHeader: 'api-key' }, OPENAI, OLLAMA)).toMatchObject({ authHeader: 'none' });
  });

  it('placeholders show the defaults the store will use (output: a quarter of the context, at most the provider cap and 32 768)', () => {
    expect(formDefaults(newForm(OLLAMA), OLLAMA)).toEqual({ contextTokens: 32_768, maxOutputTokens: 8192, requestTimeoutS: 300 });
    expect(formDefaults({ ...newForm(OLLAMA), contextTokens: '200000' }, OLLAMA)).toMatchObject({ maxOutputTokens: 32_768 });
    expect(formDefaults(newForm(ANTHROPIC), ANTHROPIC)).toEqual({ contextTokens: 200_000, maxOutputTokens: 32_768, requestTimeoutS: 600 });
    // A provider cap below a quarter of the context wins; a tiny typed context still gives the 256-token floor.
    expect(formDefaults({ ...newForm(OLLAMA), contextTokens: '128000' }, { ...OLLAMA, maxOutputCap: 4096 })).toMatchObject({ maxOutputTokens: 4096 });
    expect(formDefaults({ ...newForm(OLLAMA), contextTokens: '1000' }, OLLAMA)).toMatchObject({ maxOutputTokens: 256 });
  });
});

describe('AI provider texts (UA-12)', () => {
  it('the data-sharing text names the exact address; OpenRouter adds that data is passed on', () => {
    expect(sharingText({ origin: 'https://api.openai.com', preset: 'openai' })).toBe('Documents, release notes and source are sent to https://api.openai.com.');
    expect(sharingText({ origin: 'https://openrouter.ai', preset: 'openrouter' })).toBe('Documents, release notes and source are sent to https://openrouter.ai, and passed on to the provider of the model you choose.');
  });

  it('top bar: state first (not set up, not ready, ready, paused for the daily cap or a quota reset ahead); the title has the reason', () => {
    const now = Date.parse('2026-12-29T12:00:00Z');
    const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const profile = { id: 'p1', name: 'Gemini', kind: 'gemini' as const, model: 'gemini-test', host: 'generativelanguage.googleapis.com' };
    const st = (o: Partial<Parameters<typeof topBarText>[0] & object>) => ({ ready: true, profile, lastQuota: null, capReached: false, ...o });
    const tb = (s: Parameters<typeof topBarText>[0]) => topBarText(s, now, time);
    expect(tb(null)).toEqual({ text: 'AI …', state: 'off', title: 'AI …. Open Settings → AI providers.' });
    expect(tb(st({ ready: false, profile: null }))).toEqual({ text: 'AI not set up', state: 'off', title: 'AI not set up. Open Settings → AI providers.' });
    expect(tb(st({ ready: false }))).toMatchObject({ text: 'AI not ready · Gemini · gemini-test', state: 'off' });
    expect(tb(st({}))).toEqual({ text: 'AI ready · Gemini · gemini-test', state: 'ready', title: 'AI ready · Gemini · gemini-test. Open Settings → AI providers.' });
    expect(tb(st({ lastQuota: { at: '2026-12-29T11:00:00Z', resetsAt: '2026-12-29T13:00:00Z' } }))).toEqual({
      text: 'AI paused · Gemini · gemini-test', state: 'paused', title: "AI paused · Gemini · gemini-test: the provider's quota is used up until 13:00. Open Settings → AI providers.",
    });
    expect(tb(st({ lastQuota: { at: '2026-12-29T11:00:00Z', resetsAt: '2026-12-29T11:30:00Z' } })).state).toBe('ready');
    expect(tb(st({ lastQuota: { at: '2026-12-29T11:00:00Z', resetsAt: null } })).state).toBe('ready');
    expect(tb(st({ profile: { ...profile, kind: 'claude-code', name: 'Claude Code', model: null, host: null } })).text).toBe('AI ready · Claude Code');
    expect(tb(st({ capReached: true }))).toEqual({
      text: 'AI paused · Gemini · gemini-test', state: 'paused', title: 'AI paused · Gemini · gemini-test: the daily token cap is reached; AI jobs wait until midnight. Open Settings → AI providers.',
    });
    // Not ready wins over the cap: the blockers are what the QA must fix first.
    expect(tb(st({ ready: false, capReached: true })).state).toBe('off');
    // The default time format is the computer's local time.
    expect(topBarText(st({ lastQuota: { at: '2026-12-29T11:00:00Z', resetsAt: '2026-12-29T13:00:00Z' } }), now).title).toContain(new Date(Date.parse('2026-12-29T13:00:00Z')).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  });

  it('report steps in reading order; durations and grouped numbers', () => {
    expect(stepRows({ toolCalling: 'unknown', modelFound: 'ok', authenticated: 'failed', reachable: 'ok' }).map((r) => `${r.label}:${r.state}`)).toEqual([
      'Server reached:ok', 'Key accepted:failed', 'Model found:ok', 'Tool calling works:unknown',
    ]);
    expect(stepRows({ toolCalling: 'ok', modelFound: 'ok', authenticated: 'ok', reachable: 'ok' }, true).map((r) => r.label)).toEqual([
      'Server reached', 'Access allowed (no key)', 'Model found', 'Tool calling works',
    ]);
    expect([duration(0), duration(999), duration(1234)]).toEqual(['0 ms', '999 ms', '1.2 s']);
    expect([grouped(8192), grouped(200_000), grouped(1_000_000_000)]).toEqual(['8 192', '200 000', '1 000 000 000']);
  });
});
