// Pure helpers of the "AI providers" settings (UA-12; Universal AI design §2.1, §3.8): the add/edit form,
// labels and plain texts. No React and no IPC, so they are unit-tested (aiForm.test.ts). Ranges are
// checked again in the main process; the form only turns its text fields into the save request.
import { defaultOutputTokens, type API_KINDS, type AUTH_HEADERS, type EFFORTS, type TOKEN_FIELDS } from '../../shared/aiKinds';
import type { IpcRequest, IpcResponse } from '../../shared/ipc';

export type Preset = IpcResponse<'ai.profiles.presets'>['presets'][number];
export type ProfilesList = IpcResponse<'ai.profiles.list'>;
export type ProfileDto = Extract<ProfilesList, { state: 'ok' }>['profiles'][number];
export type ApiProfileDto = Exclude<ProfileDto, { kind: 'claude-code' }>;
export type TestReport = Extract<IpcResponse<'ai.profiles.test'>, { ok: true }>['report'];
type ApiKind = (typeof API_KINDS)[number];
type AuthHeader = (typeof AUTH_HEADERS)[number];
type Effort = (typeof EFFORTS)[number];
type TokenField = (typeof TOKEN_FIELDS)[number];
type SaveRequest = IpcRequest<'ai.profiles.save'>;

export const KIND_LABEL: Record<ProfileDto['kind'], string> = {
  'claude-code': 'Claude Code',
  'openai-chat': 'OpenAI-compatible (Chat Completions)',
  'openai-responses': 'OpenAI Responses',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic Messages API',
};

export const KEY_HEADER_LABEL: Record<AuthHeader, string> = {
  bearer: 'Authorization: Bearer',
  'api-key': 'api-key',
  'x-api-key': 'x-api-key',
  'x-goog-api-key': 'x-goog-api-key',
  none: 'No key (a server on this computer)',
};

export const EFFORT_LABEL: Record<Effort, string> = { low: 'Low', medium: 'Medium', high: 'High' };

/** The form's fields as typed. Number fields are text: empty means the provider's default (the daily cap: off). */
export interface AiForm {
  /** null: a new profile. */
  id: string | null;
  kind: ApiKind;
  preset: string;
  name: string;
  baseUrl: string;
  model: string;
  authHeader: AuthHeader;
  tokenField: '' | TokenField;
  contextTokens: string;
  maxOutputTokens: string;
  requestTimeoutS: string;
  dailyTokenCap: string;
  reasoningEffort: '' | Effort;
}

export const presetKey = (p: { kind: string; id: string }): string => `${p.kind}/${p.id}`;

export function findPreset(presets: readonly Preset[], kind: string, id: string): Preset | null {
  return presets.find((p) => p.kind === kind && p.id === id) ?? null;
}

/** A new profile from a preset: its label, address, default key header and suggested model. */
export function newForm(p: Preset): AiForm {
  return {
    id: null,
    kind: p.kind,
    preset: p.id,
    name: p.label,
    baseUrl: p.baseUrl,
    model: p.defaultModel ?? '',
    authHeader: p.authHeaders[0] ?? 'bearer',
    tokenField: p.tokenField ?? '',
    contextTokens: '',
    maxOutputTokens: '',
    requestTimeoutS: '',
    dailyTokenCap: '',
    reasoningEffort: '',
  };
}

/** The form for an existing profile, filled with its stored settings. */
export function editForm(p: ApiProfileDto): AiForm {
  return {
    id: p.id,
    kind: p.kind,
    preset: p.preset,
    name: p.name,
    baseUrl: p.baseUrl,
    model: p.model,
    authHeader: p.authHeader,
    tokenField: p.tokenField ?? '',
    contextTokens: String(p.contextTokens),
    maxOutputTokens: String(p.maxOutputTokens),
    requestTimeoutS: String(p.requestTimeoutS),
    dailyTokenCap: p.dailyTokenCap === null ? '' : String(p.dailyTokenCap),
    reasoningEffort: p.reasoningEffort ?? '',
  };
}

/**
 * Another preset chosen in the form. A new profile starts again from that preset (keeping a name the QA
 * typed). An existing profile keeps its kind (it cannot change) and what the QA set; an address or key
 * header that only came from the old preset follows the new one.
 */
export function switchPreset(f: AiForm, from: Preset | null, to: Preset): AiForm {
  if (f.id === null) return { ...newForm(to), name: from && f.name !== from.label && f.name.trim() !== '' ? f.name : to.label };
  return {
    ...f,
    preset: to.id,
    baseUrl: from && f.baseUrl === from.baseUrl ? to.baseUrl : f.baseUrl,
    authHeader: to.authHeaders.includes(f.authHeader) ? f.authHeader : (to.authHeaders[0] ?? f.authHeader),
    reasoningEffort: to.effort ? f.reasoningEffort : '',
  };
}

/** A whole number typed with optional spaces, commas or underscores; undefined when empty. */
function whole(text: string, what: string, errors: string[]): number | undefined {
  const t = text.trim().replace(/[\s,_]/g, '');
  if (t === '') return undefined;
  const n = Number(t);
  if (!/^\d+$/.test(t) || !Number.isSafeInteger(n)) {
    errors.push(`${what}: enter a whole number.`);
    return undefined;
  }
  return n;
}

/** The save request (no key: keys go through ai.profiles.setKey only), or what to fix first. */
export function saveRequest(f: AiForm, p: Preset): { ok: true; req: SaveRequest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const contextTokens = whole(f.contextTokens, 'Context size', errors);
  const maxOutputTokens = whole(f.maxOutputTokens, 'Output limit', errors);
  const requestTimeoutS = whole(f.requestTimeoutS, 'Request timeout', errors);
  const dailyTokenCap = whole(f.dailyTokenCap, 'Daily token cap', errors);
  if (errors.length > 0) return { ok: false, errors };
  const req: SaveRequest = {
    ...(f.id !== null ? { id: f.id } : {}),
    kind: f.kind,
    name: f.name,
    preset: p.id,
    baseUrl: f.baseUrl.trim(),
    model: f.model.trim(),
    authHeader: f.authHeader,
    ...(f.kind === 'openai-chat' && f.tokenField !== '' ? { tokenField: f.tokenField } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(requestTimeoutS !== undefined ? { requestTimeoutS } : {}),
    dailyTokenCap: dailyTokenCap ?? null,
    ...(p.effort ? { reasoningEffort: f.reasoningEffort === '' ? null : f.reasoningEffort } : {}),
  };
  return { ok: true, req };
}

/** The defaults the empty number fields stand for (shown as placeholders). */
export function formDefaults(f: AiForm, p: Preset): { contextTokens: number; maxOutputTokens: number; requestTimeoutS: number } {
  const typed = Number(f.contextTokens.trim().replace(/[\s,_]/g, ''));
  const context = f.contextTokens.trim() !== '' && Number.isSafeInteger(typed) && typed > 0 ? typed : p.contextTokens;
  return { contextTokens: p.contextTokens, maxOutputTokens: defaultOutputTokens(context, p.maxOutputCap), requestTimeoutS: p.requestTimeoutS };
}

/** The data-sharing text the QA accepts for one address (design §2.1). */
export function sharingText(p: Pick<ApiProfileDto, 'origin' | 'preset'>): string {
  const passedOn = p.preset === 'openrouter' || p.preset === 'openrouter-responses' ? ", and passed on to the provider of the model you choose" : '';
  return `Documents, release notes and source are sent to ${p.origin}${passedOn}.`;
}

export const KEY_STATE_TEXT: Record<ApiProfileDto['key'], string> = {
  ok: 'stored (encrypted on this computer)',
  missing: 'not stored',
  unreadable: 'cannot be read on this computer; enter it again',
  'not-needed': 'not needed',
};

export const STEP_LABEL = { reachable: 'Server reached', authenticated: 'Key accepted', modelFound: 'Model found', toolCalling: 'Tool calling works' } as const;
export const STEP_STATE_TEXT = { ok: 'yes', failed: 'no', unknown: 'not checked' } as const;

/** The report's steps in reading order (API profiles only). A profile without a key has no key to accept: the server let it in. */
export function stepRows(steps: NonNullable<TestReport['steps']>, keyless = false): { key: keyof typeof STEP_LABEL; label: string; state: 'ok' | 'failed' | 'unknown' }[] {
  return (Object.keys(STEP_LABEL) as (keyof typeof STEP_LABEL)[]).map((k) => ({ key: k, label: keyless && k === 'authenticated' ? 'Access allowed (no key)' : STEP_LABEL[k], state: steps[k] }));
}

/** "1.2 s" / "350 ms" */
export function duration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** A number with thin grouping for the cards: 200000 -> "200 000". */
export function grouped(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** The host of an origin for short labels; the origin itself when it does not parse. */
export function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

/**
 * Top bar (UA-12): whether AI jobs can run now, then the active profile and model. The state comes
 * first, so a narrow window that cuts the end of the text never hides it; the title has everything.
 * "paused" while the profile's daily token cap is reached (jobs wait until local midnight), or while
 * the provider's quota answer names a reset time still ahead; a quota answer without one does not
 * claim a pause.
 */
export function topBarText(
  s: Pick<IpcResponse<'ai.status'>, 'ready' | 'profile' | 'lastQuota' | 'capReached'> | null,
  now: number,
  time: (ms: number) => string = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
): { text: string; state: 'ready' | 'off' | 'paused'; title: string } {
  const shown = (text: string, state: 'ready' | 'off' | 'paused', detail?: string) => ({ text, state, title: `${text}${detail ? `: ${detail}` : ''}. Open Settings → AI providers.` });
  if (!s) return shown('AI …', 'off');
  if (!s.profile) return shown('AI not set up', 'off');
  const who = s.profile.model ? `${s.profile.name} · ${s.profile.model}` : s.profile.name;
  if (!s.ready) return shown(`AI not ready · ${who}`, 'off');
  if (s.capReached) return shown(`AI paused · ${who}`, 'paused', 'the daily token cap is reached; AI jobs wait until midnight');
  const until = s.lastQuota?.resetsAt ? Date.parse(s.lastQuota.resetsAt) : Number.NaN;
  if (until > now) return shown(`AI paused · ${who}`, 'paused', `the provider's quota is used up until ${time(until)}`);
  return shown(`AI ready · ${who}`, 'ready');
}

/** The event other screens send after changing AI settings, so the top bar reads the status again. */
export const AI_CHANGED_EVENT = 'qawb-ai-changed';
