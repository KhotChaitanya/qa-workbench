import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { currentHash, ProjectQueue } from '../approvals/projectQueue';
import { FileStore } from '../fileStore';
import { SecretStore, type SecretCrypto } from '../secrets/secretStore';
import { AccountRegistry, nextAlias, passwordProblem, secretRefFor, type AccountResult, type NewAccount } from './accountRegistry';

const PW = 'Staging#Pass 01';
let root: string;
let keyLost: boolean;
let available: boolean;
let changed: string[];
const crypto: SecretCrypto = {
  isAvailable: async () => available,
  encrypt: async (p) => Buffer.from(p.split('').reverse().join('')),
  decrypt: async (b) => {
    if (keyLost) throw new Error('cannot decrypt');
    return { value: b.toString().split('').reverse().join(''), shouldReEncrypt: false };
  },
};
const store = () => new FileStore(path.join(root, 'data'));
const app = (roles: string[] | null) => ({
  schemaVersion: 1,
  name: 'Demo',
  slug: 'demo',
  platforms: roles ? ['web'] : ['android'],
  ...(roles
    ? { web: { baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com'], loginType: 'custom', roles } }
    : { android: { packageName: 'com.example.demo.staging', stagingCheck: { versionNamePattern: '-staging$' } } }),
});
let secrets: SecretStore;
let reg: AccountRegistry;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-acct-')));
  keyLost = false;
  available = true;
  changed = [];
  await store().writeData('app', 'apps/demo/app.yaml', app(['admin', 'viewer']) as never);
  await store().writeData('accounts', 'apps/demo/accounts.yaml', { schemaVersion: 1, accounts: [] });
  secrets = new SecretStore(path.join(root, 'secrets'), crypto);
  reg = new AccountRegistry(store, new ProjectQueue(), secrets, (s) => changed.push(s));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const raw = async () => (await store().readData('accounts', 'apps/demo/accounts.yaml')).accounts;
const hash = () => currentHash(store(), 'apps/demo/accounts.yaml');
const NEW: NewAccount = { email: 'qa-demo-admin-01@mailinator.com', role: 'admin', purpose: 'Admin from the app team', password: PW };
const ok = (r: AccountResult) => {
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.list;
};

describe('helpers', () => {
  it('secret reference, alias numbering, password rules', () => {
    expect(secretRefFor('demo', 'admin-01')).toBe('acct:demo:admin-01');
    const long = secretRefFor('a'.repeat(40), 'b'.repeat(40));
    expect(long).toMatch(/^acct:a{40}:[0-9a-f]{34}$/);
    expect(secretRefFor('a'.repeat(40), 'c'.repeat(40))).not.toBe(long);
    expect(nextAlias('admin', new Set(['admin-01', 'admin-03']))).toBe('admin-02');
    expect(passwordProblem(PW)).toBeNull();
    expect(passwordProblem(' spaces kept ')).toBeNull();
    for (const bad of ['', 'x'.repeat(201), 'two\nlines', 'tab\there']) expect(passwordProblem(bad), JSON.stringify(bad.slice(0, 8))).not.toBeNull();
  });
});

describe('AccountRegistry (FR-13 AC2/AC4/AC5)', () => {
  it('adds a manual account as active; the password is only in the encrypted store and never in the list', async () => {
    const list = ok(await reg.add('demo', await hash(), NEW));
    expect(list.roles).toEqual(['admin', 'viewer']);
    expect(list.accounts).toEqual([
      { alias: 'admin-01', email: NEW.email, role: 'admin', purpose: 'Admin from the app team', testCases: [], status: 'active', source: 'manual', createdAt: expect.any(String), password: 'ok' },
    ]);
    expect(list.hash).toBe(await hash());
    expect(JSON.stringify(list)).not.toContain(PW);
    expect(await raw()).toEqual([expect.objectContaining({ alias: 'admin-01', secretRef: 'acct:demo:admin-01', status: 'active', source: 'manual' })]);
    expect(await fs.readFile(path.join(root, 'data/apps/demo/accounts.yaml'), 'utf8')).not.toContain(PW);
    expect(await secrets.get('acct:demo:admin-01')).toEqual({ state: 'ok', value: PW });
    expect(changed).toEqual(['demo']);
    // Next alias of the role; an alias typed by the user is lower-cased.
    ok(await reg.add('demo', await hash(), { ...NEW, email: 'b@example.test' }));
    ok(await reg.add('demo', await hash(), { ...NEW, email: 'c@example.test', alias: ' Boss ', role: 'viewer', purpose: undefined }));
    expect((await raw()).map((a) => [a.alias, a.purpose ?? null])).toEqual([['admin-01', 'Admin from the app team'], ['admin-02', 'Admin from the app team'], ['boss', null]]);
  });

  it('refuses bad input with every reason; nothing is written or stored', async () => {
    ok(await reg.add('demo', await hash(), NEW));
    const before = await hash();
    const r = await reg.add('demo', before, { alias: 'admin-01', email: 'QA-DEMO-ADMIN-01@mailinator.com', role: 'support', purpose: 'x'.repeat(501), password: 'a\nb' });
    expect(r).toEqual({
      ok: false,
      conflict: false,
      errors: [
        'Role "support" is not one of this project\'s roles (admin, viewer). Add it to the project first.',
        'qa-demo-admin-01@mailinator.com is already in the registry.'.replace('qa-demo-admin-01', 'QA-DEMO-ADMIN-01'),
        'The alias "admin-01" is already used (also by retired accounts).',
        'The purpose must be at most 500 characters.',
        'The password must be one line (no tabs or line breaks).',
      ],
    });
    expect(await reg.add('demo', before, { ...NEW, email: 'not-an-email', alias: 'Bad Alias!' })).toMatchObject({ ok: false, errors: ['Enter the account email address.', 'The alias may use lower-case letters, digits, - and _ (up to 40).'] });
    expect(await reg.add('demo', before, { ...NEW, email: 'x@example.test', role: 'Admin X' })).toMatchObject({ ok: false, errors: [expect.stringMatching(/^Choose a role/)] });
    expect(await hash()).toBe(before);
    expect(await fs.readdir(path.join(root, 'secrets'))).toHaveLength(1);
  });

  it('a project without web roles (Android only) accepts any valid role name', async () => {
    await store().writeData('app', 'apps/demo/app.yaml', app(null) as never);
    const list = ok(await reg.add('demo', await hash(), { ...NEW, role: 'support' }));
    expect(list.roles).toEqual([]);
    expect(list.accounts[0]).toMatchObject({ alias: 'support-01', role: 'support' });
  });

  it('a stale list is a conflict; a missing accounts.yaml is created', async () => {
    const h = await hash();
    ok(await reg.add('demo', h, NEW));
    expect(await reg.add('demo', h, { ...NEW, email: 'other@example.test' })).toEqual({ ok: false, conflict: true, errors: [expect.stringMatching(/changed since it was opened/)] });
    expect(await raw()).toHaveLength(1);
    await fs.rm(path.join(root, 'data/apps/demo/accounts.yaml'));
    expect((await reg.list('demo')).accounts).toEqual([]);
    expect((await reg.list('demo')).hash).toBeNull();
    expect(ok(await reg.add('demo', null, { ...NEW, email: 'z@example.test', alias: 'zed' })).accounts.map((a) => a.alias)).toEqual(['zed']);
  });

  it('two adds with the same starting hash: one wins, the other gets a conflict and stores no password', async () => {
    const h = await hash();
    const rs = await Promise.all([reg.add('demo', h, { ...NEW, alias: 'one' }), reg.add('demo', h, { ...NEW, alias: 'two', email: 'two@example.test' })]);
    expect(rs.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(await fs.readdir(path.join(root, 'secrets'))).toHaveLength(1);
  });

  it('secure storage unavailable: refused with a message, nothing written', async () => {
    available = false;
    const h = await hash();
    expect(await reg.add('demo', h, NEW)).toEqual({ ok: false, conflict: false, errors: [expect.stringMatching(/Secure storage is not available/)] });
    expect(await hash()).toBe(h);
  });

  it('if accounts.yaml cannot be written, the new password is removed again', async () => {
    const bad = new AccountRegistry(() => {
      const s = store();
      s.writeData = async () => {
        throw new Error('disk full');
      };
      return s;
    }, new ProjectQueue(), secrets);
    await expect(bad.add('demo', await hash(), NEW)).rejects.toThrow('disk full');
    expect(await secrets.status('acct:demo:admin-01')).toBe('missing');
  });

  it('edit: purpose for any usable account, email only for manual ones', async () => {
    ok(await reg.add('demo', await hash(), NEW));
    const list = ok(await reg.edit('demo', await hash(), 'admin-01', { email: ' new@example.test ', purpose: '' }));
    expect(list.accounts[0]).toMatchObject({ email: 'new@example.test', purpose: null });
    const agent = { alias: 'viewer-01', email: 'qa-demo-viewer-01@mailinator.com', role: 'viewer', status: 'created' as const, secretRef: 'acct:demo:viewer-01', createdAt: '2026-12-24T10:00:00Z', source: 'agent' as const };
    await store().writeData('accounts', 'apps/demo/accounts.yaml', { schemaVersion: 1, accounts: [...(await raw()), agent] });
    expect(await reg.edit('demo', await hash(), 'viewer-01', { email: 'x@example.test', purpose: '' })).toMatchObject({ ok: false, errors: [expect.stringMatching(/registered cannot be changed/)] });
    expect(ok(await reg.edit('demo', await hash(), 'viewer-01', { email: agent.email, purpose: 'Checkout tests' })).accounts[1]).toMatchObject({ purpose: 'Checkout tests' });
    expect(await reg.edit('demo', await hash(), 'viewer-01', { email: 'NEW@example.test', purpose: '' })).toMatchObject({ ok: false });
    expect(await reg.edit('demo', await hash(), 'admin-01', { email: 'qa-demo-viewer-01@mailinator.com', purpose: '' })).toMatchObject({ ok: false, errors: [expect.stringMatching(/already in the registry/)] });
    expect(await reg.edit('demo', await hash(), 'ghost', { email: 'g@example.test', purpose: '' })).toMatchObject({ ok: false, errors: ['No account "ghost" in this project.'] });
  });

  it('a password that cannot be decrypted is reported and can be entered again (AC4)', async () => {
    ok(await reg.add('demo', await hash(), NEW));
    keyLost = true;
    expect((await reg.list('demo')).accounts[0]?.password).toBe('unreadable');
    keyLost = false;
    await fs.rm(path.join(root, 'secrets'), { recursive: true });
    expect((await reg.list('demo')).accounts[0]?.password).toBe('missing'); // e.g. data folder from another computer
    const h = await hash();
    const list = ok(await reg.setPassword('demo', h, 'admin-01', 'New-Pass-02'));
    expect(list.accounts[0]?.password).toBe('ok');
    expect(await secrets.get('acct:demo:admin-01')).toEqual({ state: 'ok', value: 'New-Pass-02' });
    expect(await reg.setPassword('demo', await hash(), 'admin-01', '')).toMatchObject({ ok: false, errors: ['Enter the password.'] });
  });

  it('setPassword on an account without a reference adds one; proposed accounts have none', async () => {
    const acc = (alias: string, status: 'created' | 'proposed') => ({ alias, email: `${alias}@example.test`, role: 'viewer', status, createdAt: '2026-12-24T10:00:00Z', source: 'agent' as const });
    await store().writeData('accounts', 'apps/demo/accounts.yaml', { schemaVersion: 1, accounts: [acc('adopt', 'created'), acc('idea', 'proposed')] });
    expect((await reg.list('demo')).accounts.map((a) => a.password)).toEqual(['none', 'none']);
    ok(await reg.setPassword('demo', await hash(), 'adopt', PW));
    expect((await raw())[0]).toMatchObject({ secretRef: 'acct:demo:adopt' });
    expect(await reg.setPassword('demo', await hash(), 'idea', PW)).toMatchObject({ ok: false, errors: ['A proposed account has no password to set.'] });
  });

  it('retire: stays listed, password deleted, alias and email stay taken by alias; email can be added again', async () => {
    ok(await reg.add('demo', await hash(), NEW));
    const list = ok(await reg.retire('demo', await hash(), 'admin-01'));
    expect(list.accounts[0]).toMatchObject({ status: 'retired', password: 'none' });
    expect((await raw())[0]?.secretRef).toBeUndefined();
    expect(await secrets.status('acct:demo:admin-01')).toBe('missing');
    expect(await reg.retire('demo', await hash(), 'admin-01')).toMatchObject({ ok: false, errors: ['The account is already retired.'] });
    expect(await reg.setPassword('demo', await hash(), 'admin-01', PW)).toMatchObject({ ok: false });
    expect(await reg.edit('demo', await hash(), 'admin-01', { email: NEW.email, purpose: 'x' })).toMatchObject({ ok: false, errors: ['A retired account cannot be changed.'] });
    expect(await reg.add('demo', await hash(), { ...NEW, alias: 'admin-01' })).toMatchObject({ ok: false });
    expect(ok(await reg.add('demo', await hash(), NEW)).accounts.map((a) => [a.alias, a.status])).toEqual([['admin-01', 'retired'], ['admin-02', 'active']]);
  });

  it('at most 500 accounts per project (retired ones count, they stay listed)', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ alias: `r-${i}`, email: `r${i}@example.test`, role: 'viewer', status: 'retired' as const, createdAt: '2026-12-24T10:00:00Z', source: 'manual' as const }));
    await store().writeData('accounts', 'apps/demo/accounts.yaml', { schemaVersion: 1, accounts: many(499) });
    ok(await reg.add('demo', await hash(), NEW));
    expect(await reg.add('demo', await hash(), { ...NEW, email: 'one-more@example.test' })).toMatchObject({ ok: false, errors: ['A project can list at most 500 accounts.'] });
  });

  it('refuses an invalid slug and an unknown project', async () => {
    await expect(reg.list('../demo')).rejects.toThrow();
    await expect(reg.list('nope')).rejects.toThrow();
    await expect(reg.add('nope', null, NEW)).rejects.toThrow();
  });
});
