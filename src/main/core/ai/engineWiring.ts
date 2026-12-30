// Engine wiring for API profiles (UA-08b; Universal AI design §3.2, §3.4d, §3.7, §3.10, §3.11; G3r B2, M2).
// - One adapter per job, made from the job's profile snapshot, on an HttpClient over the given fetch. In
//   the app that is the in-memory 'qawb-ai' session (index.ts): the OS proxy and certificates apply,
//   cookies are neither sent nor kept, redirects are refused (§3.2). Each request is logged in the job
//   log with host, model, status, duration and the provider's request id; never headers, bodies or keys.
// - Before every request the stored profile must still be the snapshot's: same kind, origin and model;
//   data sharing accepted for that origin; and, when it sends a key, the origin-bound key still stored.
//   Otherwise the job stops before sending. The key is then decrypted from the snapshot's reference,
//   masked in the job's log, set on the adapter for that one request and cleared after it, so the
//   adapter never holds it between requests.
// - After every response its usage goes into the ledger; a quota answer is recorded as the profile's
//   last quota event (AI status). The daily cap is checked before every request (engine beforeRequest).
// - A refused key marks the profile's connection test failed, for the snapshot's origin and model and the
//   key the job sent (UA-11): a key replaced while the job ran is not marked.
// - Turns answered by a provider fallback model are kept per proposal (ai-answers.json). Model names the
//   provider sends are scrubbed of the key after each request; a name that is not a model id is stored
//   as "unnamed-model" (UA-12).
import type { JobContext } from '../jobs/jobRunner';
import type { SecretStore } from '../secrets/secretStore';
import { storedModelNames, type AiAnswers } from './aiAnswers';
import type { EngineDeps } from './aiJob';
import { isApi, keyFingerprint, originOf, testedSettings, type AiProfiles } from './aiProfiles';
import type { AiUsageLedger } from './aiUsage';
import { AnthropicAdapter, type AnthropicConfig } from './engine/anthropic';
import { GeminiAdapter, type GeminiConfig } from './engine/gemini';
import { HttpClient, scrubSecret, type FetchLike, type HttpClientOptions, type HttpLogEntry } from './engine/http';
import { chatPreset, OpenAiChatAdapter, type OpenAiChatConfig } from './engine/openaiChat';
import { OpenAiResponsesAdapter, responsesPreset, type OpenAiResponsesConfig } from './engine/openaiResponses';
import { QuotaError, RequestError, type CompleteRequest, type CompleteResult, type ProviderAdapter } from './engine/types';
import type { ApiSnapshot } from './profileSnapshot';

/** The job stopped because the stored profile no longer matches its snapshot (§3.11). */
export class SettingsChangedError extends RequestError {
  constructor(why: string) {
    super(0, `The settings of the AI provider changed while the job ran (${why}), so it stopped before sending the next request.`);
    this.name = 'SettingsChangedError';
  }
}

export interface EngineWiringOptions {
  profiles: Pick<AiProfiles, 'read' | 'recordTest'>;
  secrets: Pick<SecretStore, 'get'>;
  usage: Pick<AiUsageLedger, 'record' | 'recordQuota' | 'capCheck'>;
  answers: Pick<AiAnswers, 'record'>;
  /** In the app: the 'qawb-ai' session's fetch. */
  fetch: FetchLike;
  /** `QA-Workbench/<version>` */
  userAgent: string;
  now?: () => Date;
  /** Tests: retry timing of the HttpClient. */
  http?: Pick<HttpClientOptions, 'now' | 'random' | 'sleep'>;
  /** Tests: wraps makeAdapter to watch the key being set and cleared. */
  adapterFactory?: typeof makeAdapter;
}

/** One job-log line per HTTP attempt (§3.2): no headers, bodies or keys. */
export function httpLogLine(e: HttpLogEntry): string {
  const head = `http ${e.host} ${e.model}:`;
  if (e.outcome === 'retry') return `${head} retrying after ${e.errorKind ?? 'an error'} (attempt ${e.attempt})`;
  const status = e.status === null ? 'no answer' : `HTTP ${e.status}`;
  const kind = e.outcome === 'error' && e.errorKind ? `, ${e.errorKind}` : '';
  return `${head} ${status} in ${e.durationMs} ms (attempt ${e.attempt}${kind}${e.requestId ? `, request ${e.requestId}` : ''})`;
}

function headerFits(snap: ApiSnapshot, allowed: readonly string[]): void {
  if (!allowed.includes(snap.authHeader)) throw new RequestError(0, `The profile "${snap.name}" has a key header (${snap.authHeader}) that does not fit its provider type. Check it in Settings.`);
}

/**
 * The adapter of the snapshot's kind with no key in it. `setKey` puts the key into the adapter's own
 * configuration (the adapters read it per request) and takes it out again.
 */
export function makeAdapter(snap: ApiSnapshot, http: HttpClient): { adapter: ProviderAdapter; setKey: (key: string | null) => void } {
  const common = { http, baseUrl: snap.baseUrl, reasoningEffort: snap.reasoningEffort, timeoutMs: snap.requestTimeoutS * 1000 };
  switch (snap.kind) {
    case 'openai-chat': {
      headerFits(snap, ['bearer', 'api-key', 'none']);
      const preset = chatPreset(snap.preset);
      const cfg: OpenAiChatConfig = {
        ...common,
        key: null,
        authHeader: snap.authHeader as OpenAiChatConfig['authHeader'],
        tokenField: snap.tokenField ?? preset.tokenField,
        replayReasoningContent: preset.replayReasoningContent,
      };
      return { adapter: new OpenAiChatAdapter(cfg), setKey: (k) => { cfg.key = k; } };
    }
    case 'openai-responses': {
      headerFits(snap, ['bearer', 'none']);
      const cfg: OpenAiResponsesConfig = { ...common, key: null, authHeader: snap.authHeader as OpenAiResponsesConfig['authHeader'], statelessFields: responsesPreset(snap.preset).statelessFields };
      return { adapter: new OpenAiResponsesAdapter(cfg), setKey: (k) => { cfg.key = k; } };
    }
    case 'gemini': {
      headerFits(snap, ['x-goog-api-key']);
      const cfg: GeminiConfig = { ...common, key: '' };
      return { adapter: new GeminiAdapter(cfg), setKey: (k) => { cfg.key = k ?? ''; } };
    }
    case 'anthropic': {
      headerFits(snap, ['x-api-key']);
      const cfg: AnthropicConfig = { ...common, preset: snap.preset === 'anthropic' ? 'anthropic' : 'custom', key: '' };
      return { adapter: new AnthropicAdapter(cfg), setKey: (k) => { cfg.key = k ?? ''; } };
    }
  }
}

/**
 * The re-check of §3.11 before a request: the stored profile is still the snapshot's and its data
 * sharing and key still hold for the snapshot's origin. Returns the key (null when none is sent).
 */
export async function checkedKey(o: Pick<EngineWiringOptions, 'profiles' | 'secrets'>, snap: ApiSnapshot): Promise<string | null> {
  const read = await o.profiles.read();
  if (!read.ok) throw new SettingsChangedError('the AI settings file cannot be read');
  const p = read.file.profiles.find((x) => x.id === snap.profileId);
  if (!p) throw new SettingsChangedError('the profile was removed');
  if (!isApi(p) || p.kind !== snap.kind) throw new SettingsChangedError('its provider type changed');
  const where = originOf(p.baseUrl);
  if ('error' in where || where.origin !== snap.origin) throw new SettingsChangedError('its address changed');
  if (p.model !== snap.model) throw new SettingsChangedError('its model changed');
  if (p.privacyAcceptedOrigin !== snap.origin) throw new SettingsChangedError(`sending data to ${snap.origin} is no longer accepted`);
  if (snap.keyRef === null) return null;
  const k = await o.secrets.get(snap.keyRef);
  if (k.state === 'missing') throw new SettingsChangedError('its API key was removed');
  if (k.state === 'unreadable') throw new SettingsChangedError('its API key cannot be read');
  return k.value;
}

/**
 * The provider names the answering model (and, for a fallback, the declining one). A name that carries
 * the key (a misbehaving gateway) is scrubbed before it reaches the engine's counts, the job log or
 * ai-answers.json, which the review screen shows (UA-12).
 */
function withScrubbedModels(r: CompleteResult, key: string | null): CompleteResult {
  if (key === null) return r;
  const model = scrubSecret(r.answeredBy.model, key);
  const fallbackFrom = r.answeredBy.fallbackFrom === null ? null : scrubSecret(r.answeredBy.fallbackFrom, key);
  if (model === r.answeredBy.model && fallbackFrom === r.answeredBy.fallbackFrom) return r;
  return { ...r, answeredBy: { model, fallbackFrom } };
}

/** The job's adapter: the re-check and the key before each request, the ledger after it. */
class GuardedAdapter implements ProviderAdapter {
  constructor(
    private readonly o: EngineWiringOptions,
    private readonly ctx: JobContext<unknown>,
    private readonly snap: ApiSnapshot,
    private readonly inner: { adapter: ProviderAdapter; setKey: (key: string | null) => void },
    /** Fingerprint of the key each job's latest request sent, by snapshot (one per job). */
    private readonly sent: WeakMap<ApiSnapshot, string | null>,
  ) {}

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const key = await checkedKey(this.o, this.snap);
    if (key !== null) this.ctx.mask(key);
    req.signal.throwIfAborted();
    this.sent.set(this.snap, key === null ? null : keyFingerprint(key));
    this.inner.setKey(key);
    try {
      const r = await this.inner.adapter.complete(req);
      await this.o.usage.record(this.snap.profileId, r.usage);
      return withScrubbedModels(r, key);
    } catch (e) {
      if (e instanceof QuotaError) await this.o.usage.recordQuota(this.snap.profileId, e.resetsAt);
      throw e;
    } finally {
      this.inner.setKey(null);
    }
  }
}

export function createEngineDeps(o: EngineWiringOptions): EngineDeps {
  const now = (): Date => o.now?.() ?? new Date();
  const sent = new WeakMap<ApiSnapshot, string | null>();
  return {
    adapter: async (ctx, snap) => {
      const http = new HttpClient({ fetch: o.fetch, userAgent: o.userAgent, log: (e) => ctx.log(`[ai] ${httpLogLine(e)}`), ...o.http });
      return new GuardedAdapter(o, ctx, snap, (o.adapterFactory ?? makeAdapter)(snap, http), sent);
    },
    keyRefused: async (snap, message) => {
      const keySent = sent.get(snap);
      if (keySent === undefined) return; // no request of this job was sent
      // Refused (no change) when the profile's origin, model or key changed meanwhile: its test is stale anyway.
      await o.profiles.recordTest(snap.profileId, { ok: false, message, target: { origin: snap.origin, model: snap.model, keyFingerprint: keySent, settings: testedSettings(snap) } });
    },
    dailyCap: async (snap) => {
      if (snap.dailyTokenCap === null) return null;
      const c = await o.usage.capCheck(snap.profileId, snap.dailyTokenCap);
      return c.reached ? `Daily AI token cap of "${snap.name}" reached (${c.used} of ${snap.dailyTokenCap} tokens today).` : null;
    },
    fallbackAnswers: (proposalId, snap, stats) =>
      o.answers.record(proposalId, { profileId: snap.profileId, model: snap.model, turns: stats.turns, fallbackTurns: stats.fallbackTurns, answeredBy: storedModelNames(stats.fallbackModels) }),
    now,
  };
}
