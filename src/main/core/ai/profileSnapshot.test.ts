import { describe, expect, it } from 'vitest';
import { claudeCheck, CLAUDE_PROFILE } from './__fixtures__/aiCheck';
import type { ApiProfile } from './aiProfiles';
import { keyRef } from './aiProfiles';
import { NO_PROFILE_TEXT, type AiCheck } from './aiStatus';
import type { ClaudeStatusView } from './claudeStatus';
import { ADD_PROVIDER_HINT, NOT_READY_TEXT, takeSnapshot } from './profileSnapshot';

const view = (over: Partial<ClaudeStatusView> = {}): ClaudeStatusView => ({
  checkedAt: '2026-12-29T10:00:00Z',
  binary: { path: '/bin/claude', source: 'ide' },
  binaryProblem: null,
  version: '2.1.348',
  versionState: 'ok',
  auth: 'signed-in',
  authMethod: null,
  personal: { exists: false, exclusionVerified: true, accepted: false },
  available: true,
  blockers: [],
  warnings: [],
  min: '2.1.348',
  maxTested: '2.1.348',
  ...over,
});

const gemini: ApiProfile = {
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
  privacyAcceptedOrigin: 'https://generativelanguage.googleapis.com',
};

const apiCheck = (p: ApiProfile, ready = true, blockers: string[] = []): AiCheck => ({
  status: { checkedAt: 'x', ready, profile: { id: p.id, name: p.name, kind: p.kind, model: p.model, host: new URL(p.baseUrl).host }, key: 'ok', blockers, warnings: [], lastQuota: null, capReached: false },
  profile: p,
  claude: null,
});

describe('takeSnapshot (UA-08a, design §2.2 step 1, §3.11)', () => {
  it('Claude Code ready: binary and version from the same check, frozen', () => {
    const r = takeSnapshot(claudeCheck(view()));
    expect(r).toEqual({ ok: true, snapshot: { kind: 'claude-code', profileId: CLAUDE_PROFILE.id, name: 'Claude Code', binary: '/bin/claude', version: '2.1.348' } });
    expect(r.ok && Object.isFrozen(r.snapshot)).toBe(true);
  });

  it('Claude Code not ready: the first blocker as a sentence, plus the API-provider hint (m4)', () => {
    expect(takeSnapshot(claudeCheck(view({ available: false, blockers: ['Claude Code is not signed in. Run `claude`.', 'second'] })))).toEqual({
      ok: false,
      message: `Claude Code is not signed in. Run \`claude\`. ${ADD_PROVIDER_HINT}`,
    });
    expect(takeSnapshot(claudeCheck(view({ blockers: ['No full stop'] })))).toEqual({ ok: false, message: `No full stop. ${ADD_PROVIDER_HINT}` });
    // Ready by its blockers but no binary (G3r B2 case 2): never dispatched to runClaude.
    expect(takeSnapshot(claudeCheck(view({ binary: null })))).toEqual({ ok: false, message: `Sign in to Claude Code to enable AI features. ${ADD_PROVIDER_HINT}` });
  });

  it('API profile ready: every setting the job needs, the origin-bound key reference, never the key; frozen', () => {
    const r = takeSnapshot(apiCheck({ ...gemini, reasoningEffort: 'low', dailyTokenCap: 50_000 }));
    expect(r).toEqual({
      ok: true,
      snapshot: {
        kind: 'gemini',
        profileId: 'p00000002',
        name: 'Gemini',
        preset: 'gemini',
        provider: 'Google Gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        origin: 'https://generativelanguage.googleapis.com',
        host: 'generativelanguage.googleapis.com',
        model: 'gemini-test',
        authHeader: 'x-goog-api-key',
        keyRef: keyRef('p00000002', 'https://generativelanguage.googleapis.com'),
        tokenField: null,
        reasoningEffort: 'low',
        contextTokens: 200_000,
        maxOutputTokens: 32_768,
        requestTimeoutS: 300,
        dailyTokenCap: 50_000,
      },
    });
    expect(r.ok && Object.isFrozen(r.snapshot)).toBe(true);
    const local = takeSnapshot(apiCheck({ ...gemini, kind: 'openai-chat', preset: 'ollama', baseUrl: 'http://localhost:11434/v1', authHeader: 'none', tokenField: 'max_tokens' }));
    expect(local.ok && local.snapshot).toMatchObject({ keyRef: null, tokenField: 'max_tokens', origin: 'http://localhost:11434', host: 'localhost:11434', provider: 'Ollama (this computer)' });
  });

  it('API profile not ready: its first blocker, without the Claude Code hint; no active profile', () => {
    expect(takeSnapshot(apiCheck(gemini, false, ['Enter the API key of "Gemini" in Settings.']))).toEqual({ ok: false, message: 'Enter the API key of "Gemini" in Settings.' });
    expect(takeSnapshot(apiCheck(gemini, false))).toEqual({ ok: false, message: NOT_READY_TEXT });
    const none: AiCheck = { status: { checkedAt: 'x', ready: false, profile: null, key: 'not-needed', blockers: [NO_PROFILE_TEXT], warnings: [], lastQuota: null, capReached: false }, profile: null, claude: null };
    expect(takeSnapshot(none)).toEqual({ ok: false, message: NO_PROFILE_TEXT });
    expect(takeSnapshot({ ...none, status: { ...none.status, blockers: ['AI settings are damaged.'] } })).toEqual({ ok: false, message: 'AI settings are damaged.' });
  });
});
