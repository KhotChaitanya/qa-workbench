// Status mapping for a Claude round (F2-02b, design §3.1 "Status mapping", FRS §3.4).
// - usage limit (the adapter stopped on a rejected rate_limit_event, or an error result that says so;
//   S-01 g could not trigger a real one, so the on-fail rule applies: an is_error result with a limit
//   message is a usage limit) -> waiting-for-user "AI quota reached — try again later", retryable;
// - sign-in problems (HTTP 401, "not logged in", expired token) -> "Sign in to Claude Code to enable AI
//   features" and the AI status is refreshed (BR-08);
// - no result, an error result, too many turns -> failed, nothing applied;
// - transient rate limits are retried by the CLI itself (api_retry) and never reach this point.
// Engine path (UA-08a, Universal AI design §3.7), added beside the Claude mapping, which is unchanged:
// - done -> end gates; the daily token cap -> waiting-for-user until the next local midnight;
// - QuotaError (rate limit after the retries, billing or spend limit) -> waiting-for-user, retryable;
// - AuthError -> failed with the adapter's fixed text; the profile's connection test is marked failed;
// - RequestError / TransientError (after the retries) -> failed with the short provider text;
// - the other engine stops (turns, time, tokens, filtered, cut off, invalid calls, finish) -> failed.
// - Provider texts are fixed or scrubbed by the adapters (§3.2); they never contain the key.
import type { ClaudeRunOutcome } from './claudeAdapter';
import type { ResultEvent } from './claudeStream';
import { nextLocalMidnight } from './aiUsage';
import type { EngineResult, EngineStats } from './engine/agentEngine';
import { AuthError, QuotaError, RequestError, TransientError } from './engine/types';

export const QUOTA_MESSAGE = 'AI quota reached — try again later';
export const SIGN_IN_MESSAGE = 'Sign in to Claude Code to enable AI features';

export type AiVerdict =
  | { kind: 'ok'; result: ResultEvent }
  /** `message` (engine path) replaces QUOTA_MESSAGE when the provider said more, e.g. billing. */
  | { kind: 'usage-limit'; resetsAt: Date | null; message?: string }
  | { kind: 'signed-out' }
  | { kind: 'failed'; message: string }
  // Engine path (UA-08a):
  | { kind: 'done'; stats: EngineStats }
  | { kind: 'key-refused'; message: string };

const PROVIDER_TEXT_MAX = 200;

/** One line of at most 200 characters (design §3.7: provider texts are cut). */
function short(text: string): string {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > PROVIDER_TEXT_MAX ? `${t.slice(0, PROVIDER_TEXT_MAX - 1)}…` : t;
}

function nothingApplied(text: string): string {
  const t = short(text);
  return `${/[.!?…]$/.test(t) ? t : `${t}.`} Nothing was applied.`;
}

const AUTH_RE = /authentication_failed|not logged in|invalid api key|please run \/login|oauth token (?:has )?expired|invalid bearer/i;
const USAGE_RE = /usage limit|limit reached|out of (?:extra )?usage|quota exceeded/i;
/** Claude Code has printed the reset time as "...limit reached|<epoch seconds>". */
const RESET_IN_TEXT = /\|(\d{10})(?!\d)/;

const fromEpoch = (s: number | null | undefined): Date | null => (typeof s === 'number' && Number.isFinite(s) && s > 0 ? new Date(s * 1000) : null);

export function classifyOutcome(o: ClaudeRunOutcome, maxTurns: number): AiVerdict {
  if (o.limit) return { kind: 'usage-limit', resetsAt: fromEpoch(o.limit.resetsAt) };
  const r = o.result;
  if (!r) return { kind: 'failed', message: `Claude Code ended without a result (exit ${o.exit.code ?? o.exit.signal ?? 'unknown'}); nothing was applied.` };
  if (!r.isError) return { kind: 'ok', result: r };
  if (r.apiErrorStatus === 401 || AUTH_RE.test(r.text)) return { kind: 'signed-out' };
  if (USAGE_RE.test(r.text) || (r.apiErrorStatus === 429 && o.rateLimits.some((e) => e.status === 'rejected'))) {
    const inText = RESET_IN_TEXT.exec(r.text);
    const lastKnown = [...o.rateLimits].reverse().find((e) => e.resetsAt !== null)?.resetsAt;
    return { kind: 'usage-limit', resetsAt: fromEpoch(inText ? Number(inText[1]) : lastKnown) };
  }
  if (r.subtype === 'error_max_turns') return { kind: 'failed', message: `The AI needed more than ${maxTurns} turns and was stopped; nothing was applied.` };
  const detail = r.text.trim().replace(/\s+/g, ' ').slice(0, 200);
  return { kind: 'failed', message: `Claude reported an error (${r.subtype}${r.apiErrorStatus ? `, HTTP ${r.apiErrorStatus}` : ''})${detail ? `: ${detail}` : ''}; nothing was applied.` };
}

/** An engine run that returned (design §3.7). `now` sets the end of the daily cap: the next local midnight. */
export function classifyEngineResult(r: EngineResult, now: Date): AiVerdict {
  if (r.status === 'done') return { kind: 'done', stats: r };
  if (r.reason === 'cap') return { kind: 'usage-limit', resetsAt: nextLocalMidnight(now), message: short(r.message) };
  return { kind: 'failed', message: nothingApplied(r.message) };
}

/** A provider error thrown out of the engine (§3.2, §3.7); null for anything else (a cancel or a bug of ours), which the caller rethrows. */
export function classifyEngineError(e: unknown): AiVerdict | null {
  if (e instanceof AuthError) return { kind: 'key-refused', message: short(e.message) };
  if (e instanceof QuotaError) return { kind: 'usage-limit', resetsAt: e.resetsAt !== null ? new Date(e.resetsAt) : null, message: e.retryable ? QUOTA_MESSAGE : short(e.message) };
  if (e instanceof RequestError || e instanceof TransientError) return { kind: 'failed', message: nothingApplied(e.message) };
  return null;
}
