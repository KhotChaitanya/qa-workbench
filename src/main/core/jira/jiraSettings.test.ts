import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SecretStore, SecretUnavailableError, type SecretCrypto } from '../secrets/secretStore';
import { classifyTest, emailProblem, JIRA_TOKEN_REF, JiraSettings, normalizeSite, tokenProblem } from './jiraSettings';

const TOKEN = 'ATATT3xFfGF0-test-token_123';
let tmp: string;
let userData: string;
let keyLost: boolean;
let available: boolean;
const crypto: SecretCrypto = {
  isAvailable: async () => available,
  encrypt: async (p) => Buffer.from(p.split('').reverse().join('')),
  decrypt: async (b) => {
    if (keyLost) throw new Error('cannot decrypt');
    return { value: b.toString().split('').reverse().join(''), shouldReEncrypt: false };
  },
};
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-jira-')));
  userData = path.join(tmp, 'userData');
  await fs.mkdir(userData);
  keyLost = false;
  available = true;
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

type Call = { url: string; init: RequestInit };
function fakeFetch(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer({ url, init });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function svc(f?: typeof fetch) {
  const secrets = new SecretStore(path.join(userData, 'secrets'), crypto);
  return { s: new JiraSettings(new FileStore(userData), secrets, { fetch: f }), secrets };
}
const SETUP = { siteUrl: 'https://Team.atlassian.net/', email: 'qa@example.test', token: TOKEN };

describe('input rules', () => {
  it('site: https origin only', () => {
    expect(normalizeSite(' https://Team.atlassian.net/ ')).toEqual({ site: 'https://team.atlassian.net' });
    expect(normalizeSite('https://jira.example.com:8443')).toEqual({ site: 'https://jira.example.com:8443' });
    for (const [bad, msg] of [
      ['team.atlassian.net', /Enter the Jira site/],
      ['http://team.atlassian.net', /https:\/\//],
      ['https://me:pw@team.atlassian.net', /user name or password/],
      ['https://team.atlassian.net/jira', /no path/],
      ['https://team.atlassian.net/?x=1', /no path/],
      ['https://localhost', /full site address/],
    ] as const) expect(normalizeSite(bad), bad).toEqual({ error: expect.stringMatching(msg) });
  });
  it('email and token', () => {
    expect(emailProblem('qa@example.test')).toBeNull();
    for (const bad of ['qa', 'qa@x', 'a b@example.test', `${'a'.repeat(250)}@example.test`]) expect(emailProblem(bad), bad).not.toBeNull();
    expect(tokenProblem(TOKEN)).toBeNull();
    for (const bad of ['', 'two words', 'line\nbreak', 'x'.repeat(2001)]) expect(tokenProblem(bad), JSON.stringify(bad.slice(0, 10))).not.toBeNull();
  });
});

describe('JiraSettings', () => {
  it('saves site and email per machine and the token encrypted; the view never holds the token', async () => {
    const { s, secrets } = svc();
    expect(await s.get()).toEqual({ siteUrl: null, email: null, token: 'missing', tokenProblem: null });
    const r = await s.save(SETUP);
    expect(r).toEqual({ ok: true, view: { siteUrl: 'https://team.atlassian.net', email: 'qa@example.test', token: 'ok', tokenProblem: null } });
    expect(JSON.parse(await fs.readFile(path.join(userData, 'jira.json'), 'utf8'))).toEqual({ schemaVersion: 1, siteUrl: 'https://team.atlassian.net', email: 'qa@example.test' });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    // On disk only encrypted: the token text is in no file.
    for (const f of await fs.readdir(path.join(userData, 'secrets'))) expect(await fs.readFile(path.join(userData, 'secrets', f), 'utf8')).not.toContain(TOKEN);
    expect(await secrets.get(JIRA_TOKEN_REF)).toEqual({ state: 'ok', value: TOKEN });
  });

  it('a save without a token keeps the stored one; bad input changes nothing', async () => {
    const { s, secrets } = svc();
    await s.save(SETUP);
    expect(await s.save({ siteUrl: 'https://other.atlassian.net', email: 'qa2@example.test' })).toMatchObject({ ok: true, view: { siteUrl: 'https://other.atlassian.net', token: 'ok' } });
    expect(await secrets.get(JIRA_TOKEN_REF)).toEqual({ state: 'ok', value: TOKEN });
    const bad = await s.save({ siteUrl: 'http://x.example', email: 'nope', token: 'has space' });
    expect(bad).toEqual({ ok: false, errors: [expect.stringMatching(/https/), expect.stringMatching(/email/), expect.stringMatching(/one line without spaces/)] });
    expect(await s.get()).toMatchObject({ siteUrl: 'https://other.atlassian.net', email: 'qa2@example.test', token: 'ok' });
    // A good site alone is not enough: a bad email or token also stops the whole save.
    expect(await s.save({ siteUrl: 'https://third.atlassian.net', email: 'nope', token: 'NEW-TOKEN' })).toMatchObject({ ok: false });
    expect(await s.save({ siteUrl: 'https://third.atlassian.net', email: 'qa3@example.test', token: 'new token' })).toMatchObject({ ok: false });
    expect(await s.get()).toMatchObject({ siteUrl: 'https://other.atlassian.net', email: 'qa2@example.test' });
    expect(await secrets.get(JIRA_TOKEN_REF)).toEqual({ state: 'ok', value: TOKEN });
  });

  it('an OS store that is unavailable refuses the token (nothing saved); a token that can no longer be decrypted is reported', async () => {
    const { s } = svc();
    available = false;
    await expect(s.save(SETUP)).rejects.toBeInstanceOf(SecretUnavailableError);
    await expect(fs.access(path.join(userData, 'jira.json'))).rejects.toThrow();
    available = true;
    await s.save(SETUP);
    keyLost = true;
    expect(await s.get()).toMatchObject({ token: 'unreadable', tokenProblem: expect.stringMatching(/enter it again/) });
    expect(await s.connection()).toEqual({ error: expect.stringMatching(/stored Jira API token cannot be used/) });
    expect(await s.test()).toEqual({ ok: false, error: expect.stringMatching(/cannot be used/) });
  });

  it('remove forgets site, email and token', async () => {
    const { s } = svc();
    await s.save(SETUP);
    expect(await s.clear()).toEqual({ siteUrl: null, email: null, token: 'missing', tokenProblem: null });
    await expect(fs.access(path.join(userData, 'jira.json'))).rejects.toThrow();
    expect(await s.clear()).toMatchObject({ token: 'missing' }); // twice is fine
  });
});

describe('Test connection', () => {
  it('GET /rest/api/3/myself with Basic auth, redirects not followed; only the display name comes back', async () => {
    const { f, calls } = fakeFetch(() => json(200, { accountId: 'abc', emailAddress: 'qa@example.test', displayName: 'Asha QA', timeZone: 'Asia/Kolkata' }));
    const { s } = svc(f);
    await s.save(SETUP);
    expect(await s.test()).toEqual({ ok: true, displayName: 'Asha QA' });
    expect(calls).toHaveLength(1);
    const c = calls[0] as Call;
    expect(c.url).toBe('https://team.atlassian.net/rest/api/3/myself');
    expect(c.init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { Authorization: `Basic ${Buffer.from(`qa@example.test:${TOKEN}`).toString('base64')}`, Accept: 'application/json' } });
    expect(c.init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    [401, /did not accept the email and API token/],
    [403, /refused access \(403\)/],
    [404, /No Jira REST API/],
    [429, /limiting requests/],
    [503, /server error \(HTTP 503\)/],
    [418, /Unexpected answer from Jira \(HTTP 418\)/],
  ])('HTTP %i is explained, without the token', async (status, msg) => {
    const { s } = svc(fakeFetch(() => json(status, { errorMessages: [`echo ${TOKEN}`] })).f);
    await s.save(SETUP);
    const r = await s.test();
    expect(r).toEqual({ ok: false, error: expect.stringMatching(msg) });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('a redirect names only the other https origin; network failures and timeouts are explained', async () => {
    const { s: a } = svc(fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://real.atlassian.net/rest/api/3/myself?x=1' } })).f);
    await a.save(SETUP);
    expect(await a.test()).toEqual({ ok: false, error: 'Jira sent the request to another address. If that is your site, use https://real.atlassian.net' });
    expect(classifyTest(301, 'https://team.atlassian.net', 'javascript:alert(1)', null)).toEqual({ ok: false, error: 'Jira redirected the request; check the site address.' });
    expect(classifyTest(301, 'https://team.atlassian.net', 'http://evil.example/', null)).toEqual({ ok: false, error: 'Jira redirected the request; check the site address.' });
    const { s: b } = svc(fakeFetch(() => Promise.reject(new TypeError('fetch failed'))).f);
    await b.save(SETUP);
    expect(await b.test()).toEqual({ ok: false, error: 'Cannot reach https://team.atlassian.net. Check the address, the network or VPN.' });
    const { s: c } = svc(fakeFetch(() => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' }))).f);
    await c.save(SETUP);
    expect(await c.test()).toEqual({ ok: false, error: expect.stringMatching(/did not answer within 15 s/) });
    expect(classifyTest(200, 'https://x.example', null, { displayName: 'x'.repeat(300) })).toEqual({ ok: true, displayName: 'x'.repeat(100) });
  });

  it('before setup: no request, a clear message', async () => {
    const { f, calls } = fakeFetch(() => json(200, {}));
    const { s } = svc(f);
    expect(await s.test()).toEqual({ ok: false, error: expect.stringMatching(/not set up/) });
    await s.save({ siteUrl: SETUP.siteUrl, email: SETUP.email });
    expect(await s.test()).toEqual({ ok: false, error: expect.stringMatching(/No Jira API token is stored/) });
    expect(calls).toEqual([]);
  });
});
