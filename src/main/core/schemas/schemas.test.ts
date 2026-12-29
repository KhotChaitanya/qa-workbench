import { describe, expect, expectTypeOf, it } from 'vitest';
import { parse } from 'yaml';
import { SCHEMAS, validateData, type DataKind, type DataOf } from './index';
import { DEFAULT_EXCLUDES } from '../../../shared/sourceExcludes';

const H = 'a'.repeat(64);
const T = '2026-12-21T10:00:00Z';

/** One minimal valid document per kind. Functions, so each test gets a fresh object (useDefaults mutates). */
const valid: Record<DataKind, () => Record<string, unknown>> = {
  appConfig: () => ({ schemaVersion: 1, dataRoot: '/Users/a/QA-Workbench' }),
  jiraConfig: () => ({ schemaVersion: 1, siteUrl: 'https://team.atlassian.net', email: 'qa@example.test' }),
  aiConfig: () => ({ schemaVersion: 1, claudePath: '/Users/a/.local/bin/claude', personalInstructionsAccepted: false }),
  aiProfiles: () => ({
    schemaVersion: 1, active: 'p0000000a',
    profiles: [
      { id: 'p0000000a', name: 'Claude Code', kind: 'claude-code', dataSharingAcceptedAt: T, dataSharingCarriedOver: true },
      {
        id: 'p0000000b', name: 'Gemini', kind: 'gemini', preset: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-test',
        authHeader: 'x-goog-api-key', contextTokens: 200000, maxOutputTokens: 32768, requestTimeoutS: 300, privacyAcceptedOrigin: 'https://generativelanguage.googleapis.com',
        lastTest: { at: T, origin: 'https://generativelanguage.googleapis.com', model: 'gemini-test', ok: true, message: 'ok' },
      },
    ],
  }),
  aiUsage: () => ({
    schemaVersion: 1,
    profiles: { p0000000b: { days: { '2026-12-29': { inputTokens: 1, cachedInputTokens: 2, cacheWriteTokens: 0, outputTokens: 3, requests: 1 } }, lastQuota: { at: T } } },
  }),
  aiAnswers: () => ({
    schemaVersion: 1,
    proposals: { 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6': { at: T, profileId: 'p0000000c', model: 'claude-test', turns: 3, fallbackTurns: 1, answeredBy: { 'claude-other': 1 } } },
  }),
  workbench: () => ({ schemaVersion: 1, qaIdentity: { name: 'Asha', code: 'AS' } }),
  app: () => ({
    schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web', 'android'],
    web: {
      baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com', '*.cdn.example.com'],
      loginType: 'password', roles: ['admin', 'viewer'], loginCheckUrl: 'https://staging.demo.example.com/me', loggedInSelector: '#avatar', exploreRole: 'viewer',
    },
    android: { packageName: 'com.example.demo.staging', stagingCheck: { versionNamePattern: '-staging$' } },
    jira: { projectKey: 'DEMO', issueType: 'Bug' },
    source: { repoUrl: 'https://github.com/example/demo.git', branch: 'develop' },
  }),
  docManifest: () => ({
    schemaVersion: 1, docType: 'prd',
    entries: [{ id: 'prd-1', title: 'PRD', module: 'login', date: '2026-12-01', status: 'current', files: ['prd/login/raw/prd.docx'], hash: H, uploadedBy: 'AS', uploadedAt: T }],
  }),
  releaseManifest: () => ({
    schemaVersion: 1,
    releases: [{ id: 'r1', folder: '2026-12-20_sprint-14', label: 'Sprint 14', stagingDeployedOn: '2026-12-20', status: 'on-staging', noteType: 'delta', review: 'pending' }],
  }),
  delta: () => ({ schemaVersion: 1, releaseId: 'r1', items: [{ category: 'added', description: 'New export button', module: 'reports' }] }),
  columns: () => ({ schemaVersion: 1, mappings: [{ headerSignature: H, sheetType: 'test-cases', columns: { title: 'Test Case Name' } }] }),
  testCase: () => ({
    schemaVersion: 1, id: 'TC-DEMO-LOGIN-001', title: 'Login works', module: 'login', platforms: ['web'], role: 'admin',
    steps: [{ action: 'Open login', expected: 'Form shown' }], priority: 'P1', status: 'draft',
  }),
  accounts: () => ({
    schemaVersion: 1,
    accounts: [{ alias: 'admin-01', email: 'qa-demo-admin-01@mailinator.com', role: 'admin', status: 'active', secretRef: 'acct:demo:admin-01', createdAt: T, source: 'manual' }],
  }),
  bugsLocal: () => ({
    schemaVersion: 1,
    bugs: [{ id: 'BUG-1', summary: 'Export fails', steps: ['Click export'], expected: 'File', actual: 'Error 500', status: 'open', createdBy: 'AS', createdAt: T }],
  }),
  approval: () => ({
    schemaVersion: 1, approvalId: 'ap-1', itemType: 'script', itemId: 'p-7', contentHash: H, decision: 'approved', by: 'AS', at: T,
    files: [{ staged: 'staged/0', to: 'tests/web/login.spec.ts', sha256: H }], state: 'pending',
  }),
  proposal: () => ({ schemaVersion: 1, id: 'p-7', type: 'script', jobId: 'job-3', createdAt: T, files: ['login.spec.ts'], contentHash: H, status: 'pending-approval' }),
  run: () => ({
    schemaVersion: 1, runId: 'run-20261221-1', project: 'demo', selection: { testCaseIds: ['TC-DEMO-LOGIN-001'] }, mode: 'fast', startedAt: T,
    guard: { hostsContacted: ['staging.demo.example.com'], blocked: [{ host: 'demo.example.com', testCaseId: 'TC-DEMO-LOGIN-001', kind: 'navigation' }] },
    results: [{ testCaseId: 'TC-DEMO-LOGIN-001', status: 'failed', durationMs: 1200, retries: 1, evidence: ['trace.zip'], triage: 'product-bug' }],
  }),
  sourceSync: () => ({
    schemaVersion: 1,
    syncs: [{ at: T, kind: 'update', repoUrl: 'https://github.com/example/demo.git', branch: 'develop', from: 'a'.repeat(40), to: 'b'.repeat(40), changeCount: 1, changes: [{ status: 'modified', path: 'src/app.ts' }], truncated: false }],
  }),
};

function errorsOf(kind: DataKind, data: unknown): string[] {
  const r = validateData(kind, data);
  return r.ok ? [] : r.errors.map((e) => `${e.path} ${e.message}`);
}

describe('every schema accepts a minimal valid document', () => {
  for (const kind of Object.keys(SCHEMAS) as DataKind[]) {
    it(kind, () => expect(errorsOf(kind, valid[kind]())).toEqual([]));
  }
});

describe('every schema enforces schemaVersion and unknown fields', () => {
  for (const kind of Object.keys(SCHEMAS) as DataKind[]) {
    it(kind, () => {
      expect(errorsOf(kind, { ...valid[kind](), schemaVersion: 2 })).toContain('/schemaVersion must be 1');
      expect(errorsOf(kind, { ...valid[kind](), surprise: true })).toContain('/ unknown field "surprise"');
    });
  }
});

describe('defaults', () => {
  it('fills preferences and lists in workbench.yaml', () => {
    const r = validateData('workbench', valid.workbench());
    expect(r.ok && r.value.preferences).toEqual({ runMode: 'watch', slowMoMs: 0, otpTimeoutSec: 300, workers: 2, retriesFast: 1, retriesWatch: 0, retentionRuns: 50 });
    expect(r.ok && r.value.blockedDomains).toEqual([]);
  });
  it('fills the excluded source files with the defaults (F1-05b), each call its own copy', () => {
    const a = validateData('workbench', valid.workbench());
    const b = validateData('workbench', valid.workbench());
    expect(a.ok && a.value.sourceExcludes).toEqual([...DEFAULT_EXCLUDES]);
    if (a.ok && b.ok) expect(a.value.sourceExcludes).not.toBe(b.value.sourceExcludes);
  });
  it('refuses excluded-file patterns git could read differently', () => {
    for (const bad of [['!x'], ['a b'], ['**/x'], ['x', 'x'], Array.from({ length: 51 }, (_, i) => `f${i}`)]) {
      expect(validateData('workbench', { ...valid.workbench(), sourceExcludes: bad }).ok, JSON.stringify(bad).slice(0, 30)).toBe(false);
    }
    expect(validateData('workbench', { ...valid.workbench(), sourceExcludes: [] }).ok).toBe(true);
  });
  it('fills web session defaults in app.yaml', () => {
    const r = validateData('app', valid.app());
    expect(r.ok && r.value.web).toMatchObject({ sessionTtlMin: 60, sessionMode: 'per-consumer', sessionStorageAuth: false, thirdParty: [] });
  });
});

describe('app.yaml rules', () => {
  it('requires the web block when web is a platform, and android when android is', () => {
    const a = valid.app();
    delete a['web'];
    delete a['android'];
    const errs = errorsOf('app', a);
    expect(errs).toContain('/ missing field "web"');
    expect(errs).toContain('/ missing field "android"');
  });
  it('requires an Android staging check with at least one check (FR-15 AC9)', () => {
    const a = valid.app();
    (a['android'] as Record<string, unknown>)['stagingCheck'] = {};
    expect(errorsOf('app', a).join()).toMatch(/stagingCheck must NOT have fewer than 1 properties/);
    const b = valid.app();
    delete (b['android'] as Record<string, unknown>)['stagingCheck'];
    expect(errorsOf('app', b)).toContain('/android missing field "stagingCheck"');
  });
  it('requires the login check unless loginType is custom (design §3.2)', () => {
    const a = valid.app();
    const web = a['web'] as Record<string, unknown>;
    delete web['loginCheckUrl'];
    expect(errorsOf('app', a)).toContain('/web missing field "loginCheckUrl"');
    web['loginType'] = 'custom';
    delete web['loggedInSelector'];
    expect(errorsOf('app', a)).toEqual([]);
  });
  it('rejects bad slugs, hosts, URLs and package names', () => {
    const a = valid.app();
    a['slug'] = 'Demo App';
    const web = a['web'] as Record<string, unknown>;
    web['allowedDomains'] = ['Staging.Example.com', 'https://x.com', 'evil.com/path'];
    web['baseUrls'] = { main: 'ftp://x.example.com' };
    (a['android'] as Record<string, unknown>)['packageName'] = 'demo';
    const errs = errorsOf('app', a).join('\n');
    for (const p of ['/slug', '/web/allowedDomains/0', '/web/allowedDomains/1', '/web/allowedDomains/2', '/web/baseUrls/main', '/android/packageName']) expect(errs).toContain(p);
  });
});

describe('path safety in file references', () => {
  const bad = ['../app.yaml', 'tests/../../x', '/etc/passwd', '\\\\server\\share', 'C:\\x', 'c:/x', 'a\\..\\b', 'ok\u0000.ts', ''];
  it.each(bad)('approval destination %j is rejected', (to) => {
    const a = valid.approval();
    (a['files'] as Record<string, unknown>[])[0]!['to'] = to;
    expect(errorsOf('approval', a).length).toBeGreaterThan(0);
  });
  it('accepts normal nested paths and dotted names', () => {
    for (const to of ['tests/web/login.spec.ts', 'test-cases/TC-DEMO-LOGIN-001.yaml', 'proposals/script/p-7/.hidden', 'a/..b/c']) {
      const a = valid.approval();
      (a['files'] as Record<string, unknown>[])[0]!['to'] = to;
      expect(errorsOf('approval', a), to).toEqual([]);
    }
  });
  it('staged entries must be staged/<n>', () => {
    const a = valid.approval();
    (a['files'] as Record<string, unknown>[])[0]!['staged'] = '../staged/0';
    expect(errorsOf('approval', a).length).toBeGreaterThan(0);
  });
});

describe('other rules', () => {
  it('test case ids follow TC-<APP>-<MODULE>-<NNN>', () => {
    for (const id of ['TC-demo-LOGIN-001', 'TC-DEMO-LOGIN-1', 'DEMO-LOGIN-001']) expect(errorsOf('testCase', { ...valid.testCase(), id }).length, id).toBeGreaterThan(0);
  });
  it('enum errors list the allowed values', () => {
    expect(errorsOf('testCase', { ...valid.testCase(), status: 'done' })).toContain('/status must be one of: draft, approved, automated, stale, retired');
  });
  it('hashes must be lower-case sha256 hex', () => {
    expect(errorsOf('proposal', { ...valid.proposal(), contentHash: 'ABC' }).length).toBeGreaterThan(0);
  });
  it('accounts never accept a password field', () => {
    const a = valid.accounts();
    (a['accounts'] as Record<string, unknown>[])[0]!['password'] = 'x';
    expect(errorsOf('accounts', a)).toContain('/accounts/0 unknown field "password"');
  });
  it('validates YAML as parsed by the yaml library (dates stay strings)', () => {
    const doc = parse('schemaVersion: 1\nreleaseId: r1\nitems:\n  - category: fixed\n    description: Crash on save\n');
    expect(errorsOf('delta', doc)).toEqual([]);
    const m = parse(`schemaVersion: 1\nreleases:\n  - id: r1\n    folder: 2026-12-20_s14\n    label: S14\n    stagingDeployedOn: 2026-12-20\n    status: incoming\n    noteType: delta\n    review: pending\n`);
    expect(errorsOf('releaseManifest', m)).toEqual([]);
  });
});

describe('derived TypeScript types match the schemas', () => {
  it('are precise, not any/unknown', () => {
    expectTypeOf<DataOf<'testCase'>['status']>().toEqualTypeOf<'draft' | 'approved' | 'automated' | 'stale' | 'retired'>();
    expectTypeOf<DataOf<'testCase'>['steps'][number]>().toEqualTypeOf<{ action: string; expected: string }>();
    expectTypeOf<DataOf<'run'>['results'][number]['triage']>().toEqualTypeOf<'product-bug' | 'test-bug' | 'environment' | undefined>();
    expectTypeOf<DataOf<'approval'>['state']>().toEqualTypeOf<'pending' | 'applied'>();
    expectTypeOf<NonNullable<DataOf<'app'>['web']>['loginType']>().toEqualTypeOf<'password' | 'otp' | 'sso' | 'custom'>();
    expectTypeOf<DataOf<'workbench'>['preferences']>().not.toBeAny();
  });
});
