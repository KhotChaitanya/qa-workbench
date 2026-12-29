import { describe, expect, it } from 'vitest';
import {
  AuthError,
  ProviderError,
  QuotaError,
  RequestError,
  TransientError,
  addUsage,
  emptyUsage,
  promptTokens,
} from './types';

describe('usage helpers', () => {
  it('counts the full prompt including cache reads and writes (G3r M5)', () => {
    expect(promptTokens({ input: 100, cachedInput: 9000, cacheWrite: 500, output: 40 })).toBe(9600);
    expect(promptTokens(emptyUsage())).toBe(0);
  });

  it('adds usage field by field', () => {
    const a = { input: 1, cachedInput: 2, cacheWrite: 3, output: 4 };
    expect(addUsage(a, a)).toEqual({ input: 2, cachedInput: 4, cacheWrite: 6, output: 8 });
    expect(addUsage(emptyUsage(), a)).toEqual(a);
  });
});

describe('provider errors', () => {
  it('carry a kind and their fields', () => {
    const auth = new AuthError(401, 'The provider rejected the API key.');
    expect(auth).toBeInstanceOf(ProviderError);
    expect(auth).toBeInstanceOf(Error);
    expect([auth.kind, auth.status, auth.name]).toEqual(['auth', 401, 'AuthError']);

    const quota = new QuotaError('Monthly spend cap reached.', { retryAfterMs: null, retryable: false });
    expect([quota.kind, quota.retryable, quota.retryAfterMs]).toEqual(['quota', false, null]);

    const transient = new TransientError('Provider overloaded.', 2000);
    expect([transient.kind, transient.retryAfterMs]).toEqual(['transient', 2000]);
    expect(new TransientError('x').retryAfterMs).toBeNull();

    const req = new RequestError(400, 'Prompt too long.', 'context');
    expect([req.kind, req.status, req.reason, req.message]).toEqual(['request', 400, 'context', 'Prompt too long.']);
    expect(new RequestError(404, 'model not found').reason).toBe('other');
  });
});
