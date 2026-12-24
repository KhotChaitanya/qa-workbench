import { describe, expect, it } from 'vitest';
import { classifyOutcome } from './aiOutcome';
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
