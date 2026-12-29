import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  assertNoSecret,
  createReplayFetch,
  parseRecording,
  scrubRecording,
  type Recording,
} from './recording';

const KEY = 'sk-test-0123456789abcdef';

function raw(overrides: Partial<Recording> = {}): Recording {
  return {
    schema: 1,
    label: 'chat tool call',
    recordedAt: '2026-12-29T10:00:00.000Z',
    model: 'test-model',
    request: {
      method: 'POST',
      url: 'https://api.example.test/v1/chat/completions',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'X-Api-Key': KEY },
      body: { model: 'test-model', messages: [{ role: 'user', content: `my key is ${KEY}` }] },
    },
    response: {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': 'session=abc',
        'Retry-After': '3',
        'x-ratelimit-remaining-requests': '99',
        'anthropic-ratelimit-tokens-remaining': '1000',
        'cf-ray': 'xyz',
      },
      body: { choices: [{ message: { content: `echo ${KEY}` } }], [KEY]: true },
    },
    ...overrides,
  };
}

describe('scrubRecording', () => {
  it('drops credential headers, keeps only adapter-relevant response headers, and replaces the key everywhere', () => {
    const out = scrubRecording(raw(), [KEY]);
    expect(out.request.headers).toEqual({ 'content-type': 'application/json' });
    expect(out.response.headers).toEqual({
      'content-type': 'application/json',
      'retry-after': '3',
      'x-ratelimit-remaining-requests': '99',
      'anthropic-ratelimit-tokens-remaining': '1000',
    });
    expect(JSON.stringify(out)).not.toContain(KEY);
    expect(out.request.body).toEqual({ model: 'test-model', messages: [{ role: 'user', content: `my key is ${REDACTED}` }] });
    expect(out.response.body).toEqual({ choices: [{ message: { content: `echo ${REDACTED}` } }], [REDACTED]: true });
  });

  it('redacts key query parameters and URL user info', () => {
    const rec = raw();
    rec.request.url = `https://user:pw@gen.example.test/v1beta/models/m:generateContent?key=${KEY}&alt=json`;
    const out = scrubRecording(rec, [KEY]);
    expect(out.request.url).toBe(`https://gen.example.test/v1beta/models/m:generateContent?key=${encodeURIComponent(REDACTED)}&alt=json`);
  });

  it('does not treat short strings as secrets', () => {
    const out = scrubRecording(raw(), ['abc', KEY]);
    expect(out.label).toBe('chat tool call');
  });

  it('does not change the input recording', () => {
    const rec = raw();
    scrubRecording(rec, [KEY]);
    expect(rec.request.headers.Authorization).toBe(`Bearer ${KEY}`);
  });
});

describe('assertNoSecret', () => {
  it('throws when a secret remains, including in JSON-escaped form', () => {
    expect(() => assertNoSecret({ a: `x${KEY}` }, [KEY])).toThrow(/secret/);
    const quoted = 'abc"defgh\\ij';
    expect(() => assertNoSecret({ a: quoted }, [quoted])).toThrow(/secret/);
    expect(() => assertNoSecret({ a: 'clean' }, [KEY])).not.toThrow();
  });
});

describe('parseRecording', () => {
  it('accepts a scrubbed recording after a JSON round trip', () => {
    const rec = scrubRecording(raw(), [KEY]);
    expect(parseRecording(JSON.parse(JSON.stringify(rec)))).toEqual(rec);
  });

  it('rejects other schemas and malformed parts', () => {
    expect(() => parseRecording({ ...raw(), schema: 2 })).toThrow(/schema/);
    expect(() => parseRecording({ ...raw(), request: { method: 'PUT', url: 'x', headers: {}, body: null } })).toThrow(/request/);
    expect(() => parseRecording({ ...raw(), response: { status: '200', headers: {}, body: null } })).toThrow(/response/);
    expect(() => parseRecording(null)).toThrow();
  });
});

describe('createReplayFetch', () => {
  it('serves recordings in order and records what was sent', async () => {
    const first = scrubRecording(raw(), [KEY]);
    const second = scrubRecording(
      raw({
        response: { status: 429, headers: { 'retry-after': '2', 'content-type': 'application/json' }, body: { error: { type: 'rate_limit_error' } } },
      }),
      [KEY],
    );
    const replay = createReplayFetch([first, second]);
    const r1 = await replay.fetch('https://api.example.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer live', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model' }),
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual(first.response.body);
    const r2 = await replay.fetch(new URL('https://api.example.test/v1/chat/completions'), { method: 'POST', body: 'not json' });
    expect(r2.status).toBe(429);
    expect(r2.headers.get('retry-after')).toBe('2');
    expect(replay.calls.map((c) => c.body)).toEqual([{ model: 'test-model' }, 'not json']);
    expect(replay.calls[0]?.headers.authorization).toBe('Bearer live');
    expect(replay.remaining()).toBe(0);
  });

  it('compares a key query parameter as redacted', async () => {
    const rec = raw();
    rec.request.url = `https://gen.example.test/v1beta/models/m:generateContent?key=${KEY}`;
    const replay = createReplayFetch([scrubRecording(rec, [KEY])]);
    const res = await replay.fetch('https://gen.example.test/v1beta/models/m:generateContent?key=another-live-key', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
  });

  it('fails loudly on a mismatched or extra request', async () => {
    const replay = createReplayFetch([scrubRecording(raw(), [KEY])]);
    await expect(replay.fetch('https://api.example.test/v1/other', { method: 'POST', body: '{}' })).rejects.toThrow(/expected POST/);
    await expect(replay.fetch('https://api.example.test/v1/chat/completions', { method: 'POST' })).rejects.toThrow(/no recording left/);
  });

  it('rejects at once when the signal is already aborted', async () => {
    const replay = createReplayFetch([scrubRecording(raw(), [KEY])]);
    const ac = new AbortController();
    ac.abort();
    await expect(replay.fetch('https://api.example.test/v1/chat/completions', { method: 'POST', signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(replay.remaining()).toBe(1);
  });

  it('rejects non-string bodies', async () => {
    const replay = createReplayFetch([scrubRecording(raw(), [KEY])]);
    await expect(
      replay.fetch('https://api.example.test/v1/chat/completions', { method: 'POST', body: new Uint8Array([1]) }),
    ).rejects.toThrow(/string bodies/);
  });
});
