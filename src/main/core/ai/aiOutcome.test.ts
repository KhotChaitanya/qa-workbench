import { describe, expect, it } from 'vitest';
import { classifyEngineError, classifyEngineResult, classifyOutcome, QUOTA_MESSAGE } from './aiOutcome';
import type { EngineResult } from './engine/agentEngine';
import { AuthError, QuotaError, RequestError, TransientError } from './engine/types';
import type { ClaudeRunOutcome } from './claudeAdapter';
import type { RateLimitEvent, ResultEvent } from './claudeStream';

const result = (over: Partial<ResultEvent> = {}): ResultEvent => ({ kind: 'result', subtype: 'success', isError: false, numTurns: 3, durationMs: 1000, costUsd: 0.1, terminalReason: 'completed', apiErrorStatus: null, deniedTools: [], text: 'Done.', ...over });
const rl = (status: string, resetsAt: number | null = null): RateLimitEvent => ({ kind: 'rate_limit', status, rateLimitType: 'five_hour', resetsAt });
const outcome = (over: Partial<ClaudeRunOutcome> = {}): ClaudeRunOutcome => ({ init: {}, result: result(), rateLimits: [], retries: [], deniedTools: [], limit: null, exit: { code: 0, signal: null, stopped: false, timedOut: false }, ...over });
const err = (over: Partial<ResultEvent>) => result({ isError: true, subtype: 'error_during_execution', ...over });

describe('classifyOutcome (design §3.1 status mapping)', () => {
  it('ok', () => {
    expect(classifyOutcome(outcome(), 30)).toEqual({ kind: 'ok', result: result() });
  });

  it('the adapter stopped on a usage limit: waiting with the reset time', () => {
    expect(classifyOutcome(outcome({ result: null, limit: { resetsAt: 1797846000, rateLimitType: 'five_hour' } }), 30)).toEqual({ kind: 'usage-limit', resetsAt: new Date(1797846000 * 1000) });
    expect(classifyOutcome(outcome({ limit: { resetsAt: null, rateLimitType: null } }), 30)).toEqual({ kind: 'usage-limit', resetsAt: null });
  });

  it('an error result with a limit message is a usage limit (S-01 g on-fail rule); reset from the text, else the last event', () => {
    expect(classifyOutcome(outcome({ result: err({ text: 'Claude AI usage limit reached|1797846000' }) }), 30)).toEqual({ kind: 'usage-limit', resetsAt: new Date(1797846000 * 1000) });
    expect(classifyOutcome(outcome({ result: err({ text: "You're out of extra usage · resets 5pm" }), rateLimits: [rl('allowed', 1), rl('allowed_warning', 1797846000), rl('allowed')] }), 30)).toEqual({ kind: 'usage-limit', resetsAt: new Date(1797846000 * 1000) });
    expect(classifyOutcome(outcome({ result: err({ text: 'Usage limit reached' }) }), 30)).toEqual({ kind: 'usage-limit', resetsAt: null });
    expect(classifyOutcome(outcome({ result: err({ text: 'quota exceeded' }) }), 30)).toMatchObject({ kind: 'usage-limit' });
  });

  it('HTTP 429 counts as a usage limit only with a rejected window', () => {
    expect(classifyOutcome(outcome({ result: err({ apiErrorStatus: 429, text: 'API Error' }), rateLimits: [rl('rejected', 1797846000)] }), 30)).toEqual({ kind: 'usage-limit', resetsAt: new Date(1797846000 * 1000) });
    expect(classifyOutcome(outcome({ result: err({ apiErrorStatus: 429, text: 'API Error' }), rateLimits: [rl('allowed', 1797846000)] }), 30)).toMatchObject({ kind: 'failed' });
  });

  it('sign-in problems', () => {
    for (const r of [err({ apiErrorStatus: 401, text: '' }), err({ text: 'Invalid API key · Please run /login' }), err({ text: 'OAuth token has expired' }), err({ text: 'Not logged in' }), err({ text: 'api_error:authentication_failed' })]) {
      expect(classifyOutcome(outcome({ result: r }), 30)).toEqual({ kind: 'signed-out' });
    }
  });

  it('sign-in wins over a limit word in the same message', () => {
    expect(classifyOutcome(outcome({ result: err({ apiErrorStatus: 401, text: 'usage limit' }) }), 30)).toEqual({ kind: 'signed-out' });
  });

  it('no result, too many turns, other errors: failed, nothing applied', () => {
    expect(classifyOutcome(outcome({ result: null, exit: { code: 1, signal: null, stopped: false, timedOut: false } }), 30)).toEqual({ kind: 'failed', message: 'Claude Code ended without a result (exit 1); nothing was applied.' });
    expect(classifyOutcome(outcome({ result: null, exit: { code: null, signal: 'SIGKILL', stopped: true, timedOut: false } }), 30)).toMatchObject({ message: 'Claude Code ended without a result (exit SIGKILL); nothing was applied.' });
    expect(classifyOutcome(outcome({ result: err({ subtype: 'error_max_turns', text: '' }) }), 30)).toEqual({ kind: 'failed', message: 'The AI needed more than 30 turns and was stopped; nothing was applied.' });
    expect(classifyOutcome(outcome({ result: err({ apiErrorStatus: 500, text: 'API Error:\n  500   internal' }) }), 30)).toEqual({ kind: 'failed', message: 'Claude reported an error (error_during_execution, HTTP 500): API Error: 500 internal; nothing was applied.' });
    expect(classifyOutcome(outcome({ result: err({ text: '' }) }), 30)).toEqual({ kind: 'failed', message: 'Claude reported an error (error_during_execution); nothing was applied.' });
    expect((classifyOutcome(outcome({ result: err({ text: 'x'.repeat(500) }) }), 30) as { message: string }).message.length).toBeLessThan(300);
  });

  it('the error flag decides, not the subtype', () => {
    expect(classifyOutcome(outcome({ result: err({ subtype: 'success', text: 'API Error: 500' }) }), 30)).toEqual({ kind: 'failed', message: 'Claude reported an error (success): API Error: 500; nothing was applied.' });
  });

  it('epoch 0 or junk is no reset time', () => {
    expect(classifyOutcome(outcome({ limit: { resetsAt: 0, rateLimitType: null } }), 30)).toEqual({ kind: 'usage-limit', resetsAt: null });
    expect(classifyOutcome(outcome({ result: err({ text: 'usage limit reached|12345678901234' }) }), 30)).toEqual({ kind: 'usage-limit', resetsAt: null });
  });
});

describe('engine outcome (UA-08a, Universal AI design §3.7)', () => {
  const stats = { turns: 3, usage: { input: 1, cachedInput: 0, cacheWrite: 0, output: 1 }, usedTokens: 2, usageEstimated: false, turnsByModel: { m: 3 }, fallbackTurns: 0, fallbackModels: {} };
  const failed = (reason: Extract<EngineResult, { status: 'failed' }>['reason'], message: string): EngineResult => ({ status: 'failed', reason, message, ...stats });

  it('done goes on to the end gates; engine stops fail with the reason; the daily cap waits until the next local midnight', () => {
    expect(classifyEngineResult({ status: 'done', ...stats }, new Date())).toEqual({ kind: 'done', stats: { status: 'done', ...stats } });
    expect(classifyEngineResult(failed('turns', 'The task needed more than 40 turns.'), new Date())).toEqual({ kind: 'failed', message: 'The task needed more than 40 turns. Nothing was applied.' });
    expect(classifyEngineResult(failed('finish', 'The output was not accepted after 3 attempts: a; b'), new Date())).toEqual({ kind: 'failed', message: 'The output was not accepted after 3 attempts: a; b. Nothing was applied.' });
    expect(classifyEngineResult(failed('cap', 'The daily token cap of "Local" is reached.'), new Date(2026, 11, 29, 23, 59))).toEqual({
      kind: 'usage-limit',
      resetsAt: new Date(2026, 11, 30),
      message: 'The daily token cap of "Local" is reached.',
    });
  });

  it('provider errors: key refused, quota (billing text or the usual text with the reset), request and transient failures; anything else is not ours to map', () => {
    expect(classifyEngineError(new AuthError(401, 'The provider rejected the API key (HTTP 401). Check the key in Settings.'))).toEqual({ kind: 'key-refused', message: 'The provider rejected the API key (HTTP 401). Check the key in Settings.' });
    expect(classifyEngineError(new QuotaError('No credit left.', { retryAfterMs: null, retryable: false }))).toEqual({ kind: 'usage-limit', resetsAt: null, message: 'No credit left.' });
    expect(classifyEngineError(new QuotaError('429', { retryAfterMs: 1000, retryable: true, resetsAt: Date.UTC(2026, 11, 29, 16) }))).toEqual({ kind: 'usage-limit', resetsAt: new Date(Date.UTC(2026, 11, 29, 16)), message: QUOTA_MESSAGE });
    expect(classifyEngineError(new RequestError(404, 'Model not found'))).toEqual({ kind: 'failed', message: 'Model not found. Nothing was applied.' });
    expect(classifyEngineError(new TransientError('The provider did not answer in time.', null, 'timeout'))).toEqual({ kind: 'failed', message: 'The provider did not answer in time. Nothing was applied.' });
    const long = classifyEngineError(new RequestError(400, `${'word '.repeat(80)}\n\tend`));
    expect(long?.kind === 'failed' && long.message).toBe(`${'word '.repeat(80).trim().slice(0, 199)}… Nothing was applied.`); // cut to 200, no full stop after the ellipsis
    expect(classifyEngineError(new DOMException('The operation was aborted.', 'AbortError'))).toBeNull();
    expect(classifyEngineError(new TypeError('a bug'))).toBeNull();
  });
});
