// Test connection (UA-11; Universal AI design §3.8, §3.4a, §3.4d; G3 m7, M3; G3r m3, M6).
// - API profile: one request on the profile's own adapter, through the same fetch as AI jobs (the
//   'qawb-ai' session in the app) and with a job's request shape (output limit, reasoning effort, the
//   Anthropic preset's refusal fallback), so a setting the provider refuses fails here and not in a job.
//   System "Reply by calling the tool.", one tool ping({value}), user "Call ping with value 'ok'.".
//   Pass = the turn ends with exactly one call, to ping, whose value matches /^\s*ok\s*$/i (G3 m7).
// - One attempt and no retry waits: the test reports what happened (reachable, key accepted, model
//   found, tool calling) within TEST_TIMEOUT_S, or the profile's own shorter timeout.
// - Anthropic preset: `GET /v1/models/<id>` first (model found, its limits); a larger output setting is
//   lowered to the model's `max_tokens`; the test fails when another model answered the ping (refusal
//   fallback, G3r m3). Other providers name the answering model their own way (dated OpenAI ids, Gemini
//   `modelVersion`), so there it is only reported.
// - The key is read for the profile's current origin just before the request, set on the adapter for
//   it and cleared after. The result is recorded only for the origin, model and key it ran against
//   (`recordTest`). The message is plain language and scrubbed of the key before it leaves main (G3 M3).
// - No data-sharing acceptance is needed: the ping carries no document, release note or source.
// - Usage goes into the ledger (it counts toward the daily cap); a quota answer is the last quota event.
// - Claude Code: a ClaudeStatus refresh (program, version, sign-in); its last test has no origin or
//   model (G3r M6).
import type { SecretStore } from '../secrets/secretStore';
import { isApi, keyFingerprint, testedSettings, type AiProfiles, type ApiProfile, type ClaudeCodeProfile, type ProfilesView } from './aiProfiles';
import type { AiUsageLedger } from './aiUsage';
import type { ClaudeStatus } from './claudeStatus';
import { makeAdapter } from './engineWiring';
import { ANTHROPIC_MODEL_TEXT } from './engine/anthropic';
import { GEMINI_MODEL_TEXT } from './engine/gemini';
import { HttpClient, REDIRECT_TEXT, scrubSecret, type FetchLike, type HttpRequest, type HttpResponse } from './engine/http';
import { MODEL_NOT_FOUND_TEXT, RESPONSES_ONLY_TEXT } from './engine/openaiChat';
import { AuthError, ProviderError, QuotaError, RequestError, TransientError, type CompleteResult, type ModelInfo, type ProviderAdapter, type ToolSpec } from './engine/types';
import { snapshotOf, type ApiSnapshot } from './profileSnapshot';

export const PING_SYSTEM = 'Reply by calling the tool.';
export const PING_USER = "Call ping with value 'ok'.";
export const PING_TOOL: ToolSpec = {
  name: 'ping',
  description: 'Connection test of QA Workbench: call it with the value the user gives.',
  parameters: { type: 'object', properties: { value: { type: 'string', description: 'The value to send.' } }, required: ['value'] },
};
const PASS_VALUE = /^\s*ok\s*$/i;
/** Upper bound of the test's request; a model that is still loading may need a second test. */
export const TEST_TIMEOUT_S = 120;
const MAX_MESSAGE = 500;

export type StepState = 'ok' | 'failed' | 'unknown';
export interface TestSteps {
  reachable: StepState;
  /** The key was accepted (or none is needed). */
  authenticated: StepState;
  modelFound: StepState;
  toolCalling: StepState;
}

export interface TestReport {
  passed: boolean;
  /** Plain language and scrubbed of the key; stored as the profile's last test. */
  message: string;
  /** API profiles only. */
  steps: TestSteps | null;
  /** The model that answered, as the provider names it. */
  answeredBy: string | null;
  /** Anthropic preset: the model's own limits (`GET /v1/models/<id>`). */
  modelLimits: { maxInputTokens: number | null; maxOutputTokens: number | null } | null;
  durationMs: number;
}

/** `ok: false` = the test could not run (nothing sent, nothing recorded). */
export type TestRun = { ok: true; report: TestReport; notSaved: string | null; view: ProfilesView } | { ok: false; errors: string[] };

export interface ConnectionTestOptions {
  profiles: Pick<AiProfiles, 'read' | 'recordTest' | 'list'>;
  secrets: Pick<SecretStore, 'get'>;
  usage: Pick<AiUsageLedger, 'record' | 'recordQuota'>;
  claude: Pick<ClaudeStatus, 'status'>;
  /** In the app: the 'qawb-ai' session's fetch, as for AI jobs. */
  fetch: FetchLike;
  userAgent: string;
  now?: () => number;
  /** Tests: wraps makeAdapter to watch the key being set and cleared. */
  adapterFactory?: typeof makeAdapter;
}

/** One attempt, no retries: the test reports what the provider answered. */
class OneAttempt extends HttpClient {
  override request(req: HttpRequest): Promise<HttpResponse> {
    return this.send(req, 1);
  }
}

const steps = (reachable: StepState, authenticated: StepState, modelFound: StepState, toolCalling: StepState): TestSteps => ({ reachable, authenticated, modelFound, toolCalling });
/** A provider text (which may end without a full stop) followed by what to do. */
const withHint = (text: string, hint: string): string => `${/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`} ${hint}`;
const MODEL_TEXTS: ReadonlySet<string> = new Set([MODEL_NOT_FOUND_TEXT, GEMINI_MODEL_TEXT, ANTHROPIC_MODEL_TEXT]);

/** The step a provider error stopped at and the text to show (adapter texts; provider texts in them are scrubbed). */
export function errorSteps(e: ProviderError): { steps: TestSteps; message: string } {
  if (e instanceof TransientError) {
    if (e.reason === 'server') return { steps: steps('ok', 'unknown', 'unknown', 'unknown'), message: withHint(e.message, 'The provider has a problem; test again later.') };
    if (e.reason === 'unreadable') return { steps: steps('failed', 'unknown', 'unknown', 'unknown'), message: withHint(e.message, 'Check the base URL.') };
    return { steps: steps('failed', 'unknown', 'unknown', 'unknown'), message: e.message };
  }
  if (e instanceof AuthError) return { steps: steps('ok', 'failed', 'unknown', 'unknown'), message: e.message };
  // Billing is per account, so the key was known; a rate limit may come before the key check.
  if (e instanceof QuotaError) return { steps: steps('ok', e.retryable ? 'unknown' : 'ok', 'unknown', 'unknown'), message: e.message };
  const r = e as RequestError;
  if (r.message === REDIRECT_TEXT) return { steps: steps('failed', 'unknown', 'unknown', 'unknown'), message: r.message };
  if (MODEL_TEXTS.has(r.message)) return { steps: steps('ok', 'ok', 'failed', 'unknown'), message: r.message };
  if (r.message === RESPONSES_ONLY_TEXT) return { steps: steps('ok', 'ok', 'ok', 'failed'), message: r.message };
  // A 404 that does not name the model: the address has no such API path.
  if (r.status === 404) return { steps: steps('failed', 'unknown', 'unknown', 'unknown'), message: withHint(r.message, 'Check the base URL.') };
  if (r.reason === 'context') return { steps: steps('ok', 'ok', 'ok', 'unknown'), message: r.message };
  return { steps: steps('ok', 'unknown', 'unknown', 'unknown'), message: r.message };
}

const quote = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v.slice(0, 40)) : v === undefined ? 'no value' : `a ${Array.isArray(v) ? 'list' : typeof v}`);

/** Whether a 2xx answer passes (§3.8, G3 m7). Model output in the text is cut short; the caller scrubs the whole text. */
export function judgePing(r: CompleteResult, o: { model: string; expectedIds: readonly string[] | null; maxOutputTokens: number }): { passed: boolean; steps: TestSteps; message: string } {
  const failed = (message: string): { passed: boolean; steps: TestSteps; message: string } => ({ passed: false, steps: steps('ok', 'ok', 'ok', 'failed'), message });
  const by = r.answeredBy.model;
  if (o.expectedIds && (r.answeredBy.fallbackFrom !== null || !o.expectedIds.includes(by))) {
    return {
      passed: false,
      steps: steps('ok', 'ok', 'ok', 'unknown'),
      message: `The test was answered by ${by.slice(0, 100)}, not by ${o.model} (the provider's refusal fallback), so it does not show that ${o.model} works. Test again.`,
    };
  }
  if (r.stop === 'filtered') return failed("The provider's safety filter blocked the test answer. Test again; if it repeats, choose another model.");
  if (r.stop === 'length') return failed(`The answer was cut off at the output limit (${o.maxOutputTokens} tokens) before the tool call. Raise the output limit or lower the reasoning effort.`);
  const calls = r.message.calls;
  if (r.stop === 'malformed') {
    const why = calls.find((c) => c.argsError !== undefined)?.argsError;
    return failed(`The model sent a tool call that cannot be used${why ? ` (${why.slice(0, 120)})` : ''}. It may not handle tool calling reliably.`);
  }
  if (calls.length === 0) return failed('The model answered with text instead of calling the tool. QA Workbench needs a model that supports tool calling (function calling).');
  if (calls.length > 1) return failed(`The model made ${calls.length} tool calls instead of calling ping once.`);
  const call = calls[0];
  if (!call || call.name !== 'ping') return failed(`The model called ${quote(call?.name)} instead of ping.`);
  const value = call.args !== null && typeof call.args === 'object' ? (call.args as Record<string, unknown>).value : undefined;
  if (typeof value !== 'string' || !PASS_VALUE.test(value)) return failed(`The model called ping with ${quote(value)} instead of "ok".`);
  return { passed: true, steps: steps('ok', 'ok', 'ok', 'ok'), message: '' };
}

const tokens = (n: number): string => n.toLocaleString('en-US');

export class ConnectionTest {
  private readonly running = new Map<string, Promise<TestRun>>();

  constructor(private readonly o: ConnectionTestOptions) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** Tests one profile. A second call for the same profile while one runs gets that run's result. */
  run(id: string): Promise<TestRun> {
    const current = this.running.get(id);
    if (current) return current;
    const run = this.exec(id).finally(() => this.running.delete(id));
    this.running.set(id, run);
    return run;
  }

  private async exec(id: string): Promise<TestRun> {
    const read = await this.o.profiles.read();
    if (!read.ok) return { ok: false, errors: [read.problem] };
    const p = read.file.profiles.find((x) => x.id === id);
    if (!p) return { ok: false, errors: ['This AI profile no longer exists.'] };
    return isApi(p) ? this.api(p) : this.claudeCode(p);
  }

  private async claudeCode(p: ClaudeCodeProfile): Promise<TestRun> {
    const started = this.now();
    const cs = await this.o.claude.status(true);
    const passed = cs.available;
    const message = (passed ? `Claude Code${cs.version ? ` ${cs.version}` : ''} is installed and signed in.` : (cs.blockers[0] ?? 'Claude Code is not ready.')).slice(0, MAX_MESSAGE);
    const report: TestReport = { passed, message, steps: null, answeredBy: null, modelLimits: null, durationMs: Math.max(0, this.now() - started) };
    return this.recorded(report, await this.o.profiles.recordTest(p.id, { ok: passed, message }));
  }

  private async api(p: ApiProfile): Promise<TestRun> {
    const stored = snapshotOf(p);
    const snap: ApiSnapshot = Object.freeze({ ...stored, requestTimeoutS: Math.min(stored.requestTimeoutS, TEST_TIMEOUT_S) });
    let key: string | null = null;
    if (snap.keyRef !== null) {
      const k = await this.o.secrets.get(snap.keyRef);
      if (k.state === 'missing') return { ok: false, errors: [`Enter the API key of "${p.name}" first.`] };
      if (k.state === 'unreadable') return { ok: false, errors: [`The stored API key of "${p.name}" cannot be used: ${k.reason}.`] };
      key = k.value;
    }
    let inner: ReturnType<typeof makeAdapter>;
    try {
      inner = (this.o.adapterFactory ?? makeAdapter)(snap, new OneAttempt({ fetch: this.o.fetch, userAgent: this.o.userAgent }));
    } catch (e) {
      if (e instanceof ProviderError) return { ok: false, errors: [scrubSecret(e.message, key)] };
      throw e;
    }

    const started = this.now();
    inner.setKey(key);
    let out: Awaited<ReturnType<ConnectionTest['ping']>>;
    try {
      out = await this.ping(snap, inner.adapter);
    } finally {
      inner.setKey(null);
    }
    const durationMs = Math.max(0, this.now() - started);

    const info = out.info;
    const cap = info?.maxOutputTokens !== null && info?.maxOutputTokens !== undefined && info.maxOutputTokens < p.maxOutputTokens && info.maxOutputTokens >= 256 ? info.maxOutputTokens : undefined;
    let text = out.message;
    if (out.passed) {
      text = `Connection works: ${snap.host} ${key === null ? 'answered' : 'accepted the key'} and ${(out.answeredBy ?? snap.model).slice(0, 100)} called the test tool (${(durationMs / 1000).toFixed(1)} s).`;
    }
    if (info && (info.maxInputTokens !== null || info.maxOutputTokens !== null)) {
      const parts = [info.maxInputTokens !== null ? `${tokens(info.maxInputTokens)} input` : null, info.maxOutputTokens !== null ? `${tokens(info.maxOutputTokens)} output` : null].filter(Boolean);
      text += ` The model takes up to ${parts.join(' and ')} tokens.`;
      if (cap !== undefined) text += ` This profile's output limit is lowered to ${tokens(cap)} tokens, the model's maximum.`;
      if (info.maxInputTokens !== null && p.contextTokens > info.maxInputTokens) {
        text += ` The profile's context setting (${tokens(p.contextTokens)} tokens) is larger than the model's input limit; lower it in Settings.`;
      }
    }
    const message = scrubSecret(text, key).slice(0, MAX_MESSAGE);
    const report: TestReport = {
      passed: out.passed,
      message,
      steps: out.steps,
      answeredBy: out.answeredBy === null ? null : scrubSecret(out.answeredBy.slice(0, 100), key),
      modelLimits: info ? { maxInputTokens: info.maxInputTokens, maxOutputTokens: info.maxOutputTokens } : null,
      durationMs,
    };
    const change = await this.o.profiles.recordTest(p.id, {
      ok: out.passed,
      message,
      target: { origin: snap.origin, model: snap.model, keyFingerprint: key === null ? null : keyFingerprint(key), settings: testedSettings(snap) },
      ...(cap !== undefined ? { maxOutputCap: cap } : {}),
    });
    return this.recorded(report, change);
  }

  /** The model lookup (Anthropic preset) and the ping; provider errors become a failed result. */
  private async ping(snap: ApiSnapshot, adapter: ProviderAdapter): Promise<{ passed: boolean; steps: TestSteps; message: string; answeredBy: string | null; info: ModelInfo | null }> {
    const signal = new AbortController().signal;
    let info: ModelInfo | null = null;
    try {
      const fallbackPreset = snap.kind === 'anthropic' && snap.preset === 'anthropic';
      if (fallbackPreset && adapter.modelInfo) info = await adapter.modelInfo(snap.model, signal);
      const maxOutputTokens = info?.maxOutputTokens ? Math.min(snap.maxOutputTokens, info.maxOutputTokens) : snap.maxOutputTokens;
      const r = await adapter.complete({ model: snap.model, system: PING_SYSTEM, messages: [{ role: 'user', text: PING_USER }], tools: [PING_TOOL], maxOutputTokens, signal, firstChangedIndex: null });
      await this.o.usage.record(snap.profileId, r.usage).catch(() => undefined);
      const expectedIds = fallbackPreset ? [...new Set([snap.model, ...(info ? [info.id] : [])])] : null;
      return { ...judgePing(r, { model: snap.model, expectedIds, maxOutputTokens }), answeredBy: r.answeredBy.model, info };
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e instanceof QuotaError) await this.o.usage.recordQuota(snap.profileId, e.resetsAt).catch(() => undefined);
      return { passed: false, ...errorSteps(e), answeredBy: null, info };
    }
  }

  private async recorded(report: TestReport, change: Awaited<ReturnType<AiProfiles['recordTest']>>): Promise<TestRun> {
    if (change.ok) return { ok: true, report, notSaved: null, view: change.view };
    return { ok: true, report, notSaved: change.errors.join(' '), view: await this.o.profiles.list() };
  }
}
