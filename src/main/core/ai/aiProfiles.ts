// AI provider profiles (UA-09; Universal AI design §2.1, §3.8, §3.9).
// - userData/ai-profiles.json, validated by the `aiProfiles` schema; never synced. A damaged file turns AI
//   off (Claude Code included, G3r m5) and is never overwritten except by an explicit Reset.
// - API keys live in SecretStore under a reference bound to the profile's origin, `ai:<id>:<sha8(origin)>`
//   (G3 B4): a key stored for another address is simply not found, so it can never be sent to a new one.
// - Every write (file and secrets) runs on one serial queue (G3 B4), shared with the usage ledger.
// - No method returns a key. Nothing here sends a request; Test connection (UA-11) records its result
//   through `recordTest`, bound to the origin, model, key and request settings (preset, key header) it
//   ran against; a save that changes those settings clears it (UA-12). Callers scrub a message
//   before recording it; as a second layer (UA-10) the stored texts (last test, qualification) are
//   scrubbed of the profile's key when recorded, when the key is replaced or cleared (with the old key,
//   before it goes), and when shown.
import { createHash, randomBytes } from 'node:crypto';
import { checkBaseUrl, checkPathModelId, scrubSecret } from './engine/http';
import { ANTHROPIC_PRESET } from './engine/anthropic';
import { GEMINI_PRESET } from './engine/gemini';
import { CHAT_PRESETS } from './engine/openaiChat';
import { RESPONSES_PRESETS } from './engine/openaiResponses';
import { DataFileError, type FileStore } from '../fileStore';
import { NewerSchemaError } from '../schemaVersionGate';
import type { SecretStore } from '../secrets/secretStore';
import { API_KINDS, MODEL_ID_PATTERN, PROFILE_ID_PATTERN, type AI_KINDS, type AUTH_HEADERS } from '../schemas/ai';
import { defaultOutputTokens, PROFILE_LIMITS as L } from '../../../shared/aiKinds';

export const AI_PROFILES_FILE = 'ai-profiles.json';
/** Files and folders that prove Claude Code was used before this version (§3.9, corrected at UA-09). */
const EARLIER_USE = ['ai.json', 'claude'] as const;
export const CLAUDE_CODE_NAME = 'Claude Code';
export const MAX_KEY_LENGTH = 4096;
/** As the data-file schema allows (after normalisation, which may lengthen it). */
const MAX_BASE_URL = 500;

export type AiKind = (typeof AI_KINDS)[number];
export type ApiKind = (typeof API_KINDS)[number];
export type AuthHeader = (typeof AUTH_HEADERS)[number];
export type Effort = 'low' | 'medium' | 'high';

export interface LastTest {
  at: string;
  origin?: string;
  model?: string;
  ok: boolean;
  message: string;
}

export interface Qualification {
  at: string;
  model: string;
  evalVersion: number;
  passed: boolean;
  summary: string;
}

export interface ClaudeCodeProfile {
  id: string;
  name: string;
  kind: 'claude-code';
  dataSharingAcceptedAt?: string;
  dataSharingCarriedOver?: boolean;
  lastTest?: LastTest;
  qualification?: Qualification;
}

export interface ApiProfile {
  id: string;
  name: string;
  kind: ApiKind;
  preset: string;
  baseUrl: string;
  model: string;
  authHeader: AuthHeader;
  tokenField?: 'max_completion_tokens' | 'max_tokens';
  contextTokens: number;
  maxOutputTokens: number;
  reasoningEffort?: Effort;
  requestTimeoutS: number;
  dailyTokenCap?: number;
  privacyAcceptedOrigin?: string;
  lastTest?: LastTest;
  qualification?: Qualification;
}

export type AiProfile = ClaudeCodeProfile | ApiProfile;

export interface AiProfilesFile {
  schemaVersion: 1;
  active?: string;
  profiles: AiProfile[];
}

export type KeyState = 'ok' | 'missing' | 'unreadable' | 'not-needed';

export interface ProfileView {
  profile: AiProfile;
  /** scheme + host + port of an API profile; null for Claude Code. */
  origin: string | null;
  key: KeyState;
  keyProblem: string | null;
  active: boolean;
}

export type ProfilesView = { state: 'ok'; active: string | null; profiles: ProfileView[] } | { state: 'damaged'; problem: string };
export type Change = { ok: true; view: ProfilesView } | { ok: false; errors: string[] };

export type SaveInput =
  | { id?: string; kind: 'claude-code'; name: string }
  | {
      id?: string;
      kind: ApiKind;
      name: string;
      preset: string;
      baseUrl?: string;
      model: string;
      authHeader?: AuthHeader;
      tokenField?: 'max_completion_tokens' | 'max_tokens';
      contextTokens?: number;
      maxOutputTokens?: number;
      reasoningEffort?: Effort | null;
      requestTimeoutS?: number;
      dailyTokenCap?: number | null;
    };

// ---- Presets per kind --------------------------------------------------------

export interface ProfilePreset {
  kind: ApiKind;
  id: string;
  label: string;
  baseUrl: string;
  /** Allowed auth headers; the first is the default. `none` is accepted only for a loopback origin. */
  authHeaders: readonly AuthHeader[];
  tokenField?: 'max_completion_tokens' | 'max_tokens';
  contextTokens: number;
  maxOutputCap: number;
  requestTimeoutS: number;
  /** Whether a reasoning effort may be chosen. */
  effort: boolean;
  help: string;
  /** Model ids the form suggests, and the one it fills in (UA-12); none when the provider has too many to list. */
  models?: readonly string[];
  defaultModel?: string;
}

const DEFAULT_TIMEOUT_S = 300;

export const PROFILE_PRESETS: readonly ProfilePreset[] = [
  ...CHAT_PRESETS.map(
    (p): ProfilePreset => ({
      kind: 'openai-chat',
      id: p.id,
      label: p.label,
      baseUrl: p.baseUrl,
      authHeaders: p.authHeader === 'api-key' ? ['api-key', 'bearer', 'none'] : p.authHeader === 'none' ? ['none', 'bearer'] : ['bearer', 'api-key', 'none'],
      tokenField: p.tokenField,
      contextTokens: p.contextTokens,
      maxOutputCap: 128_000,
      requestTimeoutS: DEFAULT_TIMEOUT_S,
      effort: p.reasoningEffort,
      help: p.help,
    }),
  ),
  ...RESPONSES_PRESETS.map(
    (p): ProfilePreset => ({
      kind: 'openai-responses',
      id: p.id,
      label: p.label,
      baseUrl: p.baseUrl,
      authHeaders: p.authHeader === 'none' ? ['none', 'bearer'] : ['bearer', 'none'],
      contextTokens: p.contextTokens,
      maxOutputCap: 128_000,
      requestTimeoutS: DEFAULT_TIMEOUT_S,
      effort: true,
      help: p.help,
    }),
  ),
  {
    kind: 'gemini',
    id: GEMINI_PRESET.id,
    label: GEMINI_PRESET.label,
    baseUrl: GEMINI_PRESET.baseUrl,
    authHeaders: ['x-goog-api-key'],
    contextTokens: GEMINI_PRESET.contextTokens,
    maxOutputCap: 65_536,
    requestTimeoutS: DEFAULT_TIMEOUT_S,
    effort: true,
    help: GEMINI_PRESET.help,
  },
  {
    kind: 'anthropic',
    id: ANTHROPIC_PRESET.id,
    label: ANTHROPIC_PRESET.label,
    baseUrl: ANTHROPIC_PRESET.baseUrl,
    authHeaders: ['x-api-key'],
    contextTokens: ANTHROPIC_PRESET.contextTokens,
    maxOutputCap: ANTHROPIC_PRESET.maxOutputTokens,
    requestTimeoutS: ANTHROPIC_PRESET.requestTimeoutS,
    effort: true,
    help: ANTHROPIC_PRESET.help,
    models: ANTHROPIC_PRESET.models,
    defaultModel: ANTHROPIC_PRESET.model,
  },
  {
    kind: 'anthropic',
    id: 'custom',
    label: 'Custom (Anthropic API gateway)',
    baseUrl: '',
    authHeaders: ['x-api-key'],
    contextTokens: ANTHROPIC_PRESET.contextTokens,
    maxOutputCap: ANTHROPIC_PRESET.maxOutputTokens,
    requestTimeoutS: ANTHROPIC_PRESET.requestTimeoutS,
    effort: true,
    help: 'A gateway that speaks the Anthropic Messages API with x-api-key. No refusal fallback is sent.',
  },
];

export function profilePreset(kind: ApiKind, id: string): ProfilePreset | null {
  return PROFILE_PRESETS.find((p) => p.kind === kind && p.id === id) ?? null;
}

// ---- Pure helpers ------------------------------------------------------------

const MODEL_ID_RE = new RegExp(MODEL_ID_PATTERN);
const PROFILE_ID_RE = new RegExp(PROFILE_ID_PATTERN);

export function isApi(p: AiProfile): p is ApiProfile {
  return p.kind !== 'claude-code';
}

/** The checked base URL and its origin, or the reason it cannot be used. */
export function originOf(baseUrl: string): { base: string; origin: string } | { error: string } {
  try {
    const base = checkBaseUrl(baseUrl.trim());
    return { base, origin: new URL(base).origin };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export function isLoopback(origin: string): boolean {
  const host = new URL(origin).hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/** SecretStore reference of a profile's key, bound to its origin (G3 B4). */
export function keyRef(profileId: string, origin: string): string {
  return `ai:${profileId}:${createHash('sha256').update(origin).digest('hex').slice(0, 8)}`;
}

/**
 * Names the exact key a test or job request used, so its result is recorded only while that key is
 * still the stored one (UA-11). Compared in memory only: never stored, logged or sent.
 */
export function keyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export const TEST_STALE_TEXT = 'The profile changed while it was being tested. Test it again.';
export const KEY_CHANGED_TEXT = 'The API key changed while the profile was being tested. Test it again.';

/** What a connection test (or a job whose key was refused) ran against: recorded only for exactly this. */
export interface TestTarget {
  origin: string;
  model: string;
  /** `keyFingerprint` of the key sent; null when the profile sends none. */
  keyFingerprint: string | null;
  /** `testedSettings` of the profile the request was made for. */
  settings: string;
}

/**
 * The settings besides origin and model that decide how a request is made: the preset and the key
 * header (UA-12, user decision 29 Dec 2026). A test result holds only while both are unchanged.
 */
export function testedSettings(p: { preset: string; authHeader: AuthHeader }): string {
  return `${p.preset}/${p.authHeader}`;
}

/** A key must be one line without spaces or control characters, at most 4 KB (G3 M3). */
export function keyProblem(key: string): string | null {
  if (key.length === 0) return 'Enter the API key.';
  if (key.length > MAX_KEY_LENGTH) return 'The API key is longer than 4096 characters. Paste only the key.';
  if (/[\s\p{Cc}]/u.test(key)) return 'The API key must be one line without spaces (paste it as the provider shows it).';
  return null;
}

export function newProfileId(random: () => Buffer = () => randomBytes(4)): string {
  return `p${random().toString('hex').slice(0, 8)}`;
}

/** Code-level rules the schema cannot express: unique ids, at most one Claude Code profile, a known active id. */
export function fileProblem(f: AiProfilesFile): string | null {
  const ids = new Set<string>();
  for (const p of f.profiles) {
    if (ids.has(p.id)) return `two profiles have the id ${p.id}`;
    ids.add(p.id);
  }
  if (f.profiles.filter((p) => p.kind === 'claude-code').length > 1) return 'there is more than one Claude Code profile';
  if (f.active !== undefined && !ids.has(f.active)) return 'the active profile does not exist';
  return null;
}

/** The profile with its stored messages scrubbed of this key (G3 M3; a second layer behind the callers). */
function withoutKey(p: ApiProfile, key: string): ApiProfile {
  const out: ApiProfile = { ...p };
  if (p.lastTest) out.lastTest = { ...p.lastTest, message: scrubSecret(p.lastTest.message, key) };
  if (p.qualification) out.qualification = { ...p.qualification, summary: scrubSecret(p.qualification.summary, key) };
  return out;
}

/** Serial queue: one writer for profiles, keys and the usage ledger (G3 B4). */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.tail.then(fn);
    this.tail = task.catch(() => undefined);
    return task;
  }
}

class Damaged extends Error {}

export interface AiProfilesOptions {
  now?: () => Date;
  randomId?: () => string;
}

export class AiProfiles {
  constructor(
    /** FileStore on userData. */
    private readonly userStore: FileStore,
    private readonly secrets: SecretStore,
    readonly queue: SerialQueue = new SerialQueue(),
    private readonly o: AiProfilesOptions = {},
  ) {}

  private now(): string {
    return (this.o.now?.() ?? new Date()).toISOString();
  }

  private newId(taken: AiProfile[]): string {
    for (;;) {
      const id = this.o.randomId?.() ?? newProfileId();
      if (PROFILE_ID_RE.test(id) && !taken.some((p) => p.id === id)) return id;
    }
  }

  /**
   * First start of this version (§3.9): when ai-profiles.json does not exist, create it with one
   * Claude Code profile. Earlier use of Claude Code (ai.json or userData/claude/) makes it active with
   * the data-sharing acceptance carried over; otherwise it is inactive and not accepted. Must run at
   * startup, before anything can write ai.json. An existing file, damaged or not, is left alone.
   */
  ensure(): Promise<'upgrade' | 'fresh' | 'exists'> {
    return this.queue.run(async () => {
      if (await this.userStore.exists(AI_PROFILES_FILE)) return 'exists';
      let used = false;
      for (const f of EARLIER_USE) used ||= await this.userStore.exists(f);
      const claude: ClaudeCodeProfile = { id: this.newId([]), name: CLAUDE_CODE_NAME, kind: 'claude-code' };
      if (used) Object.assign(claude, { dataSharingAcceptedAt: this.now(), dataSharingCarriedOver: true });
      await this.write({ schemaVersion: 1, ...(used ? { active: claude.id } : {}), profiles: [claude] });
      return used ? 'upgrade' : 'fresh';
    });
  }

  list(): Promise<ProfilesView> {
    return this.queue.run(() => this.view());
  }

  /** The stored file for AiStatus and the job snapshot (one read), or the problem that turns AI off. */
  read(): Promise<{ ok: true; file: AiProfilesFile } | { ok: false; problem: string }> {
    return this.queue.run(async () => {
      try {
        return { ok: true as const, file: await this.load() };
      } catch (e) {
        if (e instanceof Damaged) return { ok: false as const, problem: e.message };
        throw e;
      }
    });
  }

  save(input: SaveInput): Promise<Change> {
    return this.change(async (f) => {
      const name = input.name.trim();
      const errors: string[] = [];
      if (name.length < 1 || name.length > 200) errors.push('Enter a name (at most 200 characters).');
      const existing = input.id === undefined ? undefined : f.profiles.find((p) => p.id === input.id);
      if (input.id !== undefined && !existing) return ['This AI profile no longer exists.'];
      if (existing && existing.kind !== input.kind) return ['The provider type of a profile cannot be changed. Add a new profile instead.'];

      if (input.kind === 'claude-code') {
        if (!existing && f.profiles.some((p) => p.kind === 'claude-code')) return ['There is already a Claude Code profile.'];
        if (errors.length) return errors;
        const next: ClaudeCodeProfile = existing ? { ...(existing as ClaudeCodeProfile), name } : { id: this.newId(f.profiles), name, kind: 'claude-code' };
        f.profiles = existing ? f.profiles.map((p) => (p.id === next.id ? next : p)) : [...f.profiles, next];
        return [];
      }

      const preset = profilePreset(input.kind, input.preset);
      if (!preset) return [`Unknown provider preset "${input.preset}".`];
      const o = originOf(input.baseUrl ?? preset.baseUrl);
      if ('error' in o) errors.push(o.error);
      else if (o.base.length > MAX_BASE_URL) errors.push(`The base URL must be at most ${MAX_BASE_URL} characters.`);
      const model = input.model.trim();
      if (!MODEL_ID_RE.test(model)) errors.push('Enter the model id as the provider writes it (letters, digits and . _ : / @ + -).');
      else if (input.kind === 'gemini' || input.kind === 'anthropic') {
        try {
          checkPathModelId(input.kind === 'gemini' ? model.replace(/^models\//, '') : model);
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      const authHeader = input.authHeader ?? (preset.authHeaders[0] as AuthHeader);
      if (!preset.authHeaders.includes(authHeader)) errors.push(`This provider does not use the "${authHeader}" key header.`);
      else if (authHeader === 'none' && 'origin' in o && !isLoopback(o.origin)) errors.push('A profile without an API key must point to this computer (localhost).');
      if (input.tokenField !== undefined && input.kind !== 'openai-chat') errors.push('Only Chat Completions profiles have a token field setting.');
      const contextTokens = input.contextTokens ?? preset.contextTokens;
      if (!Number.isInteger(contextTokens) || contextTokens < L.contextMin || contextTokens > L.contextMax) errors.push(`The context size must be between ${L.contextMin} and ${L.contextMax} tokens.`);
      const maxOutputTokens = input.maxOutputTokens ?? defaultOutputTokens(contextTokens, preset.maxOutputCap);
      if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < L.outputMin || maxOutputTokens > preset.maxOutputCap) {
        errors.push(`The output limit must be between ${L.outputMin} and ${preset.maxOutputCap} tokens for this provider.`);
      } else if (maxOutputTokens >= contextTokens) errors.push('The output limit must be smaller than the context size.');
      const effort = input.reasoningEffort ?? null;
      if (effort !== null && !preset.effort) errors.push('This provider does not take a reasoning effort setting.');
      const requestTimeoutS = input.requestTimeoutS ?? preset.requestTimeoutS;
      if (!Number.isInteger(requestTimeoutS) || requestTimeoutS < L.timeoutMinS || requestTimeoutS > L.timeoutMaxS) errors.push(`The request timeout must be between ${L.timeoutMinS} and ${L.timeoutMaxS} seconds.`);
      const cap = input.dailyTokenCap ?? null;
      if (cap !== null && (!Number.isInteger(cap) || cap < L.capMin || cap > L.capMax)) errors.push(`The daily token cap must be between ${L.capMin} and ${L.capMax} tokens, or off.`);
      if (errors.length || 'error' in o) return errors;

      const old = existing as ApiProfile | undefined;
      const next: ApiProfile = {
        id: old?.id ?? this.newId(f.profiles),
        name,
        kind: input.kind,
        preset: preset.id,
        baseUrl: o.base,
        model,
        authHeader,
        ...(input.kind === 'openai-chat' ? { tokenField: input.tokenField ?? preset.tokenField ?? 'max_tokens' } : {}),
        contextTokens,
        maxOutputTokens,
        ...(effort ? { reasoningEffort: effort } : {}),
        requestTimeoutS,
        ...(cap !== null ? { dailyTokenCap: cap } : {}),
      };
      if (old) {
        const oldOrigin = new URL(old.baseUrl).origin;
        if (oldOrigin === o.origin) {
          // Same address: acceptance and qualification stay (status compares model and origin); the last
          // test stays only while the preset and key header are unchanged (UA-12).
          if (old.privacyAcceptedOrigin) next.privacyAcceptedOrigin = old.privacyAcceptedOrigin;
          if (old.lastTest && testedSettings(old) === testedSettings(next)) next.lastTest = old.lastTest;
          if (old.qualification) next.qualification = old.qualification;
        } else {
          // New address: the old key is deleted and acceptance, test and qualification are cleared (G3 B4).
          await this.secrets.delete(keyRef(old.id, oldOrigin));
        }
      }
      f.profiles = old ? f.profiles.map((p) => (p.id === next.id ? next : p)) : [...f.profiles, next];
      return [];
    });
  }

  /** Stores the key under the profile's current origin (write-only). Clears the last test (G3 B4). */
  setKey(id: string, rawKey: string): Promise<Change> {
    return this.change(async (f) => {
      const p = f.profiles.find((x) => x.id === id);
      if (!p) return ['This AI profile no longer exists.'];
      if (!isApi(p)) return ['Claude Code uses its own sign-in, not an API key.'];
      if (p.authHeader === 'none') return ['This profile does not use an API key.'];
      const key = rawKey.trim();
      const problem = keyProblem(key);
      if (problem) return [problem];
      if (!(await this.secrets.isAvailable())) return ['Secure storage is not available on this computer, so the API key cannot be saved.'];
      const ref = keyRef(p.id, new URL(p.baseUrl).origin);
      await this.forgetKey(p, ref);
      await this.secrets.set(ref, key);
      delete p.lastTest;
      return [];
    });
  }

  clearKey(id: string): Promise<Change> {
    return this.change(async (f) => {
      const p = f.profiles.find((x) => x.id === id);
      if (!p) return ['This AI profile no longer exists.'];
      if (!isApi(p)) return ['Claude Code uses its own sign-in, not an API key.'];
      const ref = keyRef(p.id, new URL(p.baseUrl).origin);
      await this.forgetKey(p, ref);
      await this.secrets.delete(ref);
      delete p.lastTest;
      return [];
    });
  }

  remove(id: string): Promise<Change> {
    return this.change(async (f) => {
      const p = f.profiles.find((x) => x.id === id);
      if (!p) return ['This AI profile no longer exists.'];
      if (!isApi(p)) return ['The Claude Code profile cannot be removed. Make another profile active instead.'];
      await this.secrets.delete(keyRef(p.id, new URL(p.baseUrl).origin));
      f.profiles = f.profiles.filter((x) => x.id !== id);
      if (f.active === id) delete f.active;
      return [];
    });
  }

  /** Makes a profile active (null = AI off). Refused without the data-sharing acceptance (G3r B2). */
  activate(id: string | null): Promise<Change> {
    return this.change(async (f) => {
      if (id === null) {
        delete f.active;
        return [];
      }
      const p = f.profiles.find((x) => x.id === id);
      if (!p) return ['This AI profile no longer exists.'];
      if (isApi(p)) {
        const origin = new URL(p.baseUrl).origin;
        if (p.privacyAcceptedOrigin !== origin) return [`First accept that documents, release notes and source are sent to ${origin}.`];
      } else if (!p.dataSharingAcceptedAt) {
        return ['First accept that documents, release notes and source are sent to Anthropic through Claude Code.'];
      }
      f.active = id;
      return [];
    });
  }

  /**
   * Records the data-sharing acceptance: for an API profile for exactly its current origin (G3 m5),
   * for Claude Code with the time (G3r M7).
   */
  acceptPrivacy(id: string, origin?: string): Promise<Change> {
    return this.change(async (f) => {
      const p = f.profiles.find((x) => x.id === id);
      if (!p) return ['This AI profile no longer exists.'];
      if (!isApi(p)) {
        p.dataSharingAcceptedAt = this.now();
        delete p.dataSharingCarriedOver;
        return [];
      }
      const current = new URL(p.baseUrl).origin;
      if (origin !== current) return ['The provider address changed. Review where the data goes, then accept again.'];
      p.privacyAcceptedOrigin = current;
      return [];
    });
  }

  /**
   * Records a connection test result (UA-11) or a key the provider refused during a job (UA-08a, §3.7);
   * the message is already scrubbed by the caller. For an API profile only when the result is for the
   * profile's current origin and model and the key it sent is still the stored one (`target`, UA-11): a
   * test or job that ran against an older address, model or key never marks the changed profile.
   * `maxOutputCap` (Anthropic Test connection, §3.4d): the model's own output limit; a larger output
   * setting of the profile is lowered to it in the same write.
   */
  recordTest(id: string, result: { ok: boolean; message: string; target?: TestTarget; maxOutputCap?: number }): Promise<Change> {
    return this.change(async (f) => {
      const p = f.profiles.find((x) => x.id === id);
      if (!p) return ['This AI profile no longer exists.'];
      let message = result.message;
      const t = result.target;
      if (isApi(p)) {
        const origin = new URL(p.baseUrl).origin;
        if (!t || t.origin !== origin || t.model !== p.model || t.settings !== testedSettings(p)) return [TEST_STALE_TEXT];
        let stored: string | null = null;
        if (p.authHeader !== 'none') {
          const k = await this.secrets.get(keyRef(p.id, origin));
          if (k.state === 'ok') stored = k.value;
        }
        // undefined: a key is needed but none is readable, so no result can be for it.
        const current = p.authHeader === 'none' ? null : stored === null ? undefined : keyFingerprint(stored);
        if (t.keyFingerprint !== current) return [KEY_CHANGED_TEXT];
        message = scrubSecret(message, stored);
        const cap = result.maxOutputCap;
        if (cap !== undefined && Number.isInteger(cap) && cap >= L.outputMin && cap < p.maxOutputTokens) p.maxOutputTokens = cap;
      }
      p.lastTest = {
        at: this.now(),
        ok: result.ok,
        message: message.slice(0, 500),
        ...(isApi(p) && t ? { origin: t.origin, model: t.model } : {}),
      };
      return [];
    });
  }

  /**
   * Reset AI settings (§3.8, G3r M7): deletes the file and every `ai:` secret, then recreates the
   * Claude Code profile inactive and without acceptance. Works on a damaged file too.
   */
  reset(): Promise<ProfilesView> {
    return this.queue.run(async () => {
      for (const ref of await this.secrets.refs('ai:')) await this.secrets.delete(ref);
      await this.userStore.removeFile(AI_PROFILES_FILE);
      await this.write({ schemaVersion: 1, profiles: [{ id: this.newId([]), name: CLAUDE_CODE_NAME, kind: 'claude-code' }] });
      return this.view();
    });
  }

  // ---- internals (call only inside the queue) ----

  /** Before a key is replaced or deleted, the profile's stored texts lose every piece of it (UA-10). */
  private async forgetKey(p: ApiProfile, ref: string): Promise<void> {
    const old = await this.secrets.get(ref);
    if (old.state === 'ok') Object.assign(p, withoutKey(p, old.value));
  }

  private async load(): Promise<AiProfilesFile> {
    let file: AiProfilesFile;
    try {
      file = (await this.userStore.readData('aiProfiles', AI_PROFILES_FILE)) as unknown as AiProfilesFile;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        // Deleted while the app runs: a fresh, inactive Claude Code profile (as after Reset), never a migration.
        const fresh: AiProfilesFile = { schemaVersion: 1, profiles: [{ id: this.newId([]), name: CLAUDE_CODE_NAME, kind: 'claude-code' }] };
        await this.write(fresh);
        return fresh;
      }
      if (e instanceof NewerSchemaError) throw new Damaged(`AI settings (${AI_PROFILES_FILE}) were written by a newer QA Workbench. AI is off until you update the app.`);
      // The file's root path ("/") says nothing to the QA; a field path ("/profiles/0/kind") does.
      const first = e instanceof DataFileError ? e.errors[0] : undefined;
      const detail = first ? (first.path && first.path !== '/' ? `${first.path} ${first.message}` : first.message) : (e as Error).message;
      throw new Damaged(`AI settings (${AI_PROFILES_FILE}) are damaged (${detail}). AI is off until you use Reset AI settings.`);
    }
    const problem = fileProblem(file);
    if (problem) throw new Damaged(`AI settings (${AI_PROFILES_FILE}) are damaged (${problem}). AI is off until you use Reset AI settings.`);
    return file;
  }

  private async write(f: AiProfilesFile): Promise<void> {
    const problem = fileProblem(f);
    if (problem) throw new Error(`refusing to write AI settings: ${problem}`);
    await this.userStore.writeData('aiProfiles', AI_PROFILES_FILE, f);
  }

  /** Runs one change on a loaded copy; writes it only when there are no errors. Never writes a damaged file. */
  private change(fn: (f: AiProfilesFile) => Promise<string[]>): Promise<Change> {
    return this.queue.run(async () => {
      let f: AiProfilesFile;
      try {
        f = await this.load();
      } catch (e) {
        if (e instanceof Damaged) return { ok: false as const, errors: [e.message] };
        throw e;
      }
      const copy = structuredClone(f);
      const errors = await fn(copy);
      if (errors.length) return { ok: false as const, errors };
      await this.write(copy);
      return { ok: true as const, view: await this.view() };
    });
  }

  private async view(): Promise<ProfilesView> {
    let f: AiProfilesFile;
    try {
      f = await this.load();
    } catch (e) {
      if (e instanceof Damaged) return { state: 'damaged', problem: e.message };
      throw e;
    }
    const profiles: ProfileView[] = [];
    for (const p of f.profiles) {
      if (!isApi(p)) {
        profiles.push({ profile: p, origin: null, key: 'not-needed', keyProblem: null, active: f.active === p.id });
        continue;
      }
      const origin = new URL(p.baseUrl).origin;
      let key: KeyState = 'not-needed';
      let keyProblemText: string | null = null;
      let shown: ApiProfile = p;
      if (p.authHeader !== 'none') {
        const r = await this.secrets.get(keyRef(p.id, origin));
        key = r.state;
        if (r.state === 'unreadable') keyProblemText = r.reason;
        if (r.state === 'ok') shown = withoutKey(p, r.value);
      }
      profiles.push({ profile: shown, origin, key, keyProblem: keyProblemText, active: f.active === p.id });
    }
    return { state: 'ok', active: f.active ?? null, profiles };
  }
}
