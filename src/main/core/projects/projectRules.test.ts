import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { validateData, type DataOf } from '../schemas';
import { checkProjectRules, type RuleContext } from './projectRules';
import { checkReachable, type FetchLike } from './reachability';
import { ProjectService } from './projectService';

const ctx = (o: Partial<RuleContext> = {}): RuleContext => ({ blockedDomains: ['www.demo.com', '*.prod.demo.test'], blockedPackages: ['com.demo.shop'], accounts: [], ...o });

function app(o: { web?: Record<string, unknown>; android?: Record<string, unknown>; platforms?: string[] } = {}): DataOf<'app'> {
  const raw = {
    schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: o.platforms ?? ['web'],
    web: {
      baseUrls: { main: 'https://staging.demo.test/' }, allowedDomains: ['staging.demo.test'], loginType: 'custom', roles: ['admin', 'buyer'], exploreRole: 'buyer',
      ...o.web,
    },
    ...(o.android ? { android: { packageName: 'com.demo.shop.staging', stagingCheck: { versionNamePattern: '-staging$' }, ...o.android } } : {}),
  };
  const r = validateData('app', raw);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.value;
}
const msgs = (r: { errors: { path: string; message: string }[] }) => r.errors.map((e) => `${e.path} ${e.message}`);

describe('blocked domains (BR-01)', () => {
  it('a clean project passes', () => {
    expect(checkProjectRules(app(), ctx())).toEqual({ errors: [], warnings: expect.any(Array) as unknown });
    expect(checkProjectRules(app(), ctx()).errors).toEqual([]);
  });

  it('rejects allowed or third-party entries that are production', () => {
    const r = checkProjectRules(app({ web: { allowedDomains: ['staging.demo.test', 'www.demo.com'], thirdParty: ['api.prod.demo.test', '*.eu.prod.demo.test', '*.prod.demo.test'] } }), ctx());
    expect(msgs(r)).toEqual([
      '/web/allowedDomains/1 "www.demo.com" is a production domain (blocked by "www.demo.com" in Settings)',
      '/web/thirdParty/0 "api.prod.demo.test" is a production domain (blocked by "*.prod.demo.test" in Settings)',
      '/web/thirdParty/1 "*.eu.prod.demo.test" is a production domain (blocked by "*.prod.demo.test" in Settings)',
      '/web/thirdParty/2 "*.prod.demo.test" is a production domain (blocked by "*.prod.demo.test" in Settings)',
    ]);
  });

  it('the bare domain of a blocked wildcard, and look-alikes, are not blocked', () => {
    const r = checkProjectRules(app({ web: { allowedDomains: ['staging.demo.test', 'prod.demo.test', 'evilprod.demo.test', 'demo.com'] } }), ctx());
    expect(r.errors).toEqual([]);
  });

  it('a wildcard that covers a production host is a warning, not an error (the guard denies it anyway)', () => {
    const r = checkProjectRules(app({ web: { allowedDomains: ['staging.demo.test', '*.demo.com', '*.demo.test'] } }), ctx());
    expect(r.errors).toEqual([]);
    expect(r.warnings.filter((w) => w.path.startsWith('/web/allowedDomains'))).toEqual([
      { path: '/web/allowedDomains/1', message: '"*.demo.com" also covers production www.demo.com; those stay blocked' },
      { path: '/web/allowedDomains/2', message: '"*.demo.test" also covers production *.prod.demo.test; those stay blocked' },
    ]);
  });

  it('rejects a base URL or login check URL on a production host', () => {
    const r = checkProjectRules(app({ web: { allowedDomains: ['staging.demo.test', '*.demo.com'], baseUrls: { main: 'https://staging.demo.test/', shop: 'https://www.demo.com/' }, loginCheckUrl: 'https://www.demo.com/me' } }), ctx());
    expect(msgs(r)).toEqual([
      '/web/baseUrls/shop host "www.demo.com" is a production domain (blocked in Settings)',
      '/web/loginCheckUrl host "www.demo.com" is a production domain (blocked in Settings)',
    ]);
  });

  it('a web section kept for an android-only project is not checked', () => {
    const r = checkProjectRules(app({ platforms: ['android'], android: {}, web: { allowedDomains: ['www.demo.com'] } }), ctx());
    expect(r.errors).toEqual([]);
  });
});

describe('Explore role and accounts', () => {
  it('requires an Explore role that is one of the roles', () => {
    const w = app().web as Record<string, unknown>;
    delete w['exploreRole'];
    const a = app();
    a.web = w as never;
    expect(msgs(checkProjectRules(a, ctx()))).toEqual(['/web/exploreRole choose the low-privilege role Explore runs as']);
    expect(msgs(checkProjectRules(app({ web: { exploreRole: 'guest' } }), ctx()))).toEqual(['/web/exploreRole "guest" is not one of the roles']);
  });

  it('warns about roles without accounts, single-session roles without a pool, and accounts of unknown roles', () => {
    const accounts = [
      { alias: 'a1', role: 'admin', status: 'active' },
      { alias: 'b1', role: 'buyer', status: 'active' },
      { alias: 'b2', role: 'buyer', status: 'active' },
      { alias: 'old', role: 'seller', status: 'retired' },
      { alias: 'x', role: 'auditor', status: 'approved' },
    ];
    const single = checkProjectRules(app({ web: { sessionMode: 'single-session', roles: ['admin', 'buyer', 'guest'] } }), ctx({ accounts }));
    expect(single.errors).toEqual([]);
    expect(single.warnings.map((w) => w.message)).toEqual([
      'role "admin" has one active account: in single-session mode runs use one worker and AI/Explore wait for that role; add accounts to make a pool',
      'role "guest" has no active test account yet; runs that need it will not start',
      'accounts use roles that are not in the list: auditor',
    ]);
    const perConsumer = checkProjectRules(app({ web: { roles: ['admin', 'buyer'] } }), ctx({ accounts }));
    expect(perConsumer.warnings.map((w) => w.message)).toEqual(['accounts use roles that are not in the list: auditor']);
  });
});

describe('Android (FR-15 AC9/AC10)', () => {
  const android = (a: Record<string, unknown>) => app({ platforms: ['android'], android: a });

  it('rejects a blocked package, also in another letter case', () => {
    expect(msgs(checkProjectRules(android({ packageName: 'com.demo.shop' }), ctx()))).toEqual(['/android/packageName "com.demo.shop" is a production app (blocked in Settings)']);
    expect(checkProjectRules(android({ packageName: 'com.Demo.Shop' }), ctx()).errors).toHaveLength(1);
    expect(checkProjectRules(android({ packageName: 'com.demo.shop.staging' }), ctx()).errors).toEqual([]);
  });

  it('the version pattern must compile and must not match everything', () => {
    expect(msgs(checkProjectRules(android({ stagingCheck: { versionNamePattern: '(' } }), ctx()))[0]).toMatch(/^\/android\/stagingCheck\/versionNamePattern is not a valid pattern/);
    expect(msgs(checkProjectRules(android({ stagingCheck: { versionNamePattern: '.*' } }), ctx()))).toEqual([
      '/android/stagingCheck/versionNamePattern matches any version (even an empty one), so it cannot recognise a staging build',
    ]);
    const loose = checkProjectRules(android({ stagingCheck: { versionNamePattern: '\\d' } }), ctx());
    expect(loose.errors).toEqual([]);
    expect(loose.warnings.map((w) => w.message)).toEqual(['also matches a plain version such as 1.2.3, so it may accept a production build']);
    expect(checkProjectRules(android({ stagingCheck: { versionNamePattern: '-stg\\b' } }), ctx()).warnings).toEqual([]);
  });

  it('a launch check alone needs strict proxy mode (design §3.13)', () => {
    const launchOnly = { stagingCheck: { launchCheck: { selector: '~staging-banner' } } };
    expect(msgs(checkProjectRules(android(launchOnly), ctx()))).toEqual(['/android/strictProxy when the launch check is the only staging check, strict proxy mode must be on']);
    expect(checkProjectRules(android({ ...launchOnly, strictProxy: true }), ctx()).errors).toEqual([]);
    expect(checkProjectRules(android({ stagingCheck: { versionNamePattern: '-stg$', launchCheck: { selector: 'x' } } }), ctx()).errors).toEqual([]);
  });
});

describe('reachability (FR-01 AC6)', () => {
  it('status < 500 is reachable, >= 500 and network errors are not; redirects are not followed', async () => {
    const seen: { url: string; redirect: string }[] = [];
    const fake: FetchLike = async (url, init) => {
      seen.push({ url, redirect: init.redirect });
      if (url.includes('down')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      if (url.includes('slow')) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      return { status: url.includes('err') ? 503 : url.includes('moved') ? 302 : 401, body: null };
    };
    const r = await checkReachable(
      [{ name: 'a', url: 'https://ok.test/' }, { name: 'b', url: 'https://moved.test/' }, { name: 'c', url: 'https://err.test/' }, { name: 'd', url: 'https://down.test/' }, { name: 'e', url: 'https://slow.test/' }],
      fake,
      5000,
    );
    expect(r).toEqual([
      { name: 'a', url: 'https://ok.test/', ok: true, status: 401 },
      { name: 'b', url: 'https://moved.test/', ok: true, status: 302 },
      { name: 'c', url: 'https://err.test/', ok: false, status: 503, error: 'HTTP 503' },
      { name: 'd', url: 'https://down.test/', ok: false, error: 'ECONNREFUSED' },
      { name: 'e', url: 'https://slow.test/', ok: false, error: 'no answer within 5 s' },
    ]);
    expect(seen.every((s) => s.redirect === 'manual')).toBe(true);
  });
});

describe('ProjectService.validate', () => {
  let tmp: string;
  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  async function setup(fetched: string[]) {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-rules-')));
    await fs.mkdir(path.join(tmp, 'apps'));
    await fs.writeFile(path.join(tmp, 'workbench.yaml'), 'schemaVersion: 1\nqaIdentity: { name: Chaitanya Khot, code: CK01 }\nblockedDomains: [www.demo.com]\n');
    const fake: FetchLike = async (url) => {
      fetched.push(url);
      return { status: url.includes('down') ? 502 : 200, body: null };
    };
    return new ProjectService(() => new FileStore(tmp), new ProjectQueue(), { get: async () => null, set: async () => undefined }, () => undefined, fake);
  }
  const raw = (baseUrls: Record<string, string>, allowed = ['staging.demo.test']) => ({
    schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web'],
    web: { baseUrls, allowedDomains: allowed, loginType: 'custom', roles: ['buyer'], exploreRole: 'buyer' },
  });

  it('never fetches when a rule fails (a production URL is not contacted)', async () => {
    const fetched: string[] = [];
    const svc = await setup(fetched);
    const r = await svc.validate(null, raw({ main: 'https://staging.demo.test/', prod: 'https://www.demo.com/' }, ['staging.demo.test', 'www.demo.com']), true);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.reachability).toEqual([]);
    expect(fetched).toEqual([]);
  });

  it('reports an unreachable staging URL as a warning; save is still allowed', async () => {
    const fetched: string[] = [];
    const svc = await setup(fetched);
    const r = await svc.validate(null, raw({ main: 'https://staging.demo.test/', api: 'https://down.staging.demo.test/' }, ['staging.demo.test', '*.staging.demo.test']), true);
    expect(r.errors).toEqual([]);
    expect(fetched.sort()).toEqual(['https://down.staging.demo.test/', 'https://staging.demo.test/']);
    expect(r.warnings.find((w) => w.path === '/web/baseUrls/api')?.message).toBe('staging is not reachable (HTTP 502); you can still save, runs check again');
    expect((await svc.create(raw({ main: 'https://down.staging.demo.test/' }, ['*.staging.demo.test']))).ok).toBe(true);
    expect(fetched).toHaveLength(2); // save itself does not fetch
  });

  it('save refuses a blocked domain and returns warnings with a successful save', async () => {
    const svc = await setup([]);
    expect(await svc.create(raw({ main: 'https://www.demo.com/' }, ['www.demo.com']))).toMatchObject({ ok: false, errors: [{ path: '/web/allowedDomains/0' }, { path: '/web/baseUrls/main' }] });
    const ok = await svc.create(raw({ main: 'https://staging.demo.test/' }));
    expect(ok).toMatchObject({ ok: true, warnings: [{ path: '/web/roles', message: 'role "buyer" has no active test account yet; runs that need it will not start' }] });
  });
});

describe('source repository (FR-04 AC2)', () => {
  it('a URL with credentials is refused; ssh and plain https are fine', () => {
    const withSource = (repoUrl: string) => ({ ...app(), source: { repoUrl, branch: 'main' } }) as DataOf<'app'>;
    expect(msgs(checkProjectRules(withSource('https://qa:token@github.com/a/b.git'), ctx()))).toEqual(['/source/repoUrl contains a user name or password; remove it (git signs in with your credential helper or SSH key)']);
    expect(msgs(checkProjectRules(withSource('https://github.com/a/b.git'), ctx()))).toEqual([]);
    expect(msgs(checkProjectRules(withSource('git@github.com:a/b.git'), ctx()))).toEqual([]);
  });
});
