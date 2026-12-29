// Profile snapshot per AI job (UA-08a; Universal AI design §2.2 step 1, §3.11; G3r B2, m4).
// - Taken together with the readiness check, from one read of the AI settings (AiStatus.check), before
//   anything else in the job. The job dispatches on this snapshot only: activating another profile while
//   the job runs never changes where its data goes.
// - Not ready: the job is refused with the first blocker; for Claude Code with the hint that an API
//   provider is the alternative (m4). A Claude Code profile also needs the binary its status found.
// - The snapshot holds no key: an API job decrypts it from the snapshot's origin-bound reference just
//   before each request, after re-checking that the profile still matches (UA-08b, §3.11).
import { SIGN_IN_MESSAGE } from './aiOutcome';
import { isApi, keyRef, profilePreset, type ApiKind, type ApiProfile, type AuthHeader, type Effort } from './aiProfiles';
import { NO_PROFILE_TEXT, type AiCheck } from './aiStatus';

export interface ClaudeCodeSnapshot {
  readonly kind: 'claude-code';
  readonly profileId: string;
  readonly name: string;
  readonly binary: string;
  readonly version: string | null;
}

export interface ApiSnapshot {
  readonly kind: ApiKind;
  readonly profileId: string;
  readonly name: string;
  readonly preset: string;
  /** The preset's label, for the job log (e.g. "Google Gemini"). */
  readonly provider: string;
  readonly baseUrl: string;
  /** scheme + host + port; the key reference and the privacy acceptance are bound to it. */
  readonly origin: string;
  readonly host: string;
  readonly model: string;
  readonly authHeader: AuthHeader;
  /** Origin-bound secret reference; null when the profile sends no key (`none`, loopback only). */
  readonly keyRef: string | null;
  readonly tokenField: 'max_completion_tokens' | 'max_tokens' | null;
  readonly reasoningEffort: Effort | null;
  readonly contextTokens: number;
  readonly maxOutputTokens: number;
  readonly requestTimeoutS: number;
  readonly dailyTokenCap: number | null;
}

export type ProfileSnapshot = ClaudeCodeSnapshot | ApiSnapshot;

export type SnapshotResult = { ok: true; snapshot: ProfileSnapshot } | { ok: false; message: string };

export const ADD_PROVIDER_HINT = 'Or add an AI provider with an API key in Settings.';
export const NOT_READY_TEXT = 'The active AI provider is not ready. Check it in Settings.';

const sentence = (t: string): string => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);

/** The job's snapshot when the check says ready, else the text that refuses the job. */
export function takeSnapshot(c: AiCheck): SnapshotResult {
  const p = c.profile;
  if (!p) return { ok: false, message: c.status.blockers[0] ?? NO_PROFILE_TEXT };
  if (!isApi(p)) {
    const binary = c.claude?.binary?.path;
    if (!c.status.ready || !binary) return { ok: false, message: `${sentence(c.status.blockers[0] ?? SIGN_IN_MESSAGE)} ${ADD_PROVIDER_HINT}` };
    const snapshot: ClaudeCodeSnapshot = { kind: 'claude-code', profileId: p.id, name: p.name, binary, version: c.claude?.version ?? null };
    return { ok: true, snapshot: Object.freeze(snapshot) };
  }
  if (!c.status.ready) return { ok: false, message: c.status.blockers[0] ?? NOT_READY_TEXT };
  return { ok: true, snapshot: snapshotOf(p) };
}

/** The frozen snapshot of a stored API profile, with no key in it (jobs; Test connection, UA-11). */
export function snapshotOf(p: ApiProfile): ApiSnapshot {
  const url = new URL(p.baseUrl);
  return Object.freeze({
    kind: p.kind,
    profileId: p.id,
    name: p.name,
    preset: p.preset,
    provider: profilePreset(p.kind, p.preset)?.label ?? p.preset,
    baseUrl: p.baseUrl,
    origin: url.origin,
    host: url.host,
    model: p.model,
    authHeader: p.authHeader,
    keyRef: p.authHeader === 'none' ? null : keyRef(p.id, url.origin),
    tokenField: p.tokenField ?? null,
    reasoningEffort: p.reasoningEffort ?? null,
    contextTokens: p.contextTokens,
    maxOutputTokens: p.maxOutputTokens,
    requestTimeoutS: p.requestTimeoutS,
    dailyTokenCap: p.dailyTokenCap ?? null,
  });
}
