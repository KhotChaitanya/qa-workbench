import { describe, expect, it } from 'vitest';
import { validateProject } from '../../main/core/projects/projectService';
import { appFromForm, describeError, emptyForm, formFromApp, slugFromName } from './projectForm';

const existing = {
  schemaVersion: 1,
  name: 'Demo Shop',
  slug: 'demo',
  platforms: ['web', 'android'],
  archived: false,
  web: {
    baseUrls: { main: 'https://staging.demo.test/', admin: 'https://admin.staging.demo.test/' },
    allowedDomains: ['staging.demo.test', '*.staging.demo.test'],
    thirdParty: [],
    loginType: 'otp',
    roles: ['admin', 'buyer'],
    sessionTtlMin: 30,
    sessionMode: 'single-session',
    sessionStorageAuth: true,
    exploreRole: 'buyer',
    loginCheckUrl: 'https://staging.demo.test/me',
    loggedInSelector: '#avatar',
  },
  android: { packageName: 'com.demo.staging', strictProxy: true, stagingCheck: { versionNamePattern: '-stg$', launchCheck: { selector: '~banner', text: 'STAGING', timeoutSec: 20 } } },
  jira: { projectKey: 'SHOP', issueType: 'Bug', componentMap: { login: 'Auth' } },
  source: { repoUrl: 'https://git.example.com/shop.git', branch: 'develop', lastCommit: 'abcdef1' },
};

describe('project form', () => {
  it('round-trips an app.yaml, keeping fields the form does not show', () => {
    expect(appFromForm(formFromApp(existing), existing)).toEqual(existing);
  });

  it('a new project from the form passes the main-process validation', () => {
    const f = { ...emptyForm(), name: 'Demo Shop', slug: slugFromName('Demo Shop'), allowedDomains: 'Staging.Demo.test\n*.cdn.demo.test', roles: 'Admin, buyer buyer', loginCheckUrl: 'https://staging.demo.test/me', loggedInSelector: '#avatar', exploreRole: 'Buyer' };
    f.baseUrls = [{ key: 'main', url: ' https://staging.demo.test/ ' }];
    const app = appFromForm(f, null);
    expect(app).toMatchObject({ slug: 'demo-shop', platforms: ['web'], web: { allowedDomains: ['staging.demo.test', '*.cdn.demo.test'], roles: ['admin', 'buyer'], baseUrls: { main: 'https://staging.demo.test/' } } });
    expect(validateProject(app)).toMatchObject({ ok: true });
  });

  it('unticking a platform removes its section; blank optional sections are removed', () => {
    const f = { ...formFromApp(existing), android: false, jiraProjectKey: '', jiraIssueType: '', repoUrl: '', branch: '' };
    const app = appFromForm(f, existing);
    expect(app['platforms']).toEqual(['web']);
    expect(app).not.toHaveProperty('android');
    expect(app).not.toHaveProperty('jira');
    expect(app).not.toHaveProperty('source');
  });

  it('a half-filled optional section is sent as is, so the main process reports what is missing', () => {
    const app = appFromForm({ ...emptyForm(), jiraProjectKey: 'shop' }, null);
    expect(app['jira']).toEqual({ projectKey: 'SHOP' });
  });

  it('clearing the launch check selector removes the launch check', () => {
    const app = appFromForm({ ...formFromApp(existing), launchSelector: ' ' }, existing);
    expect((app['android'] as { stagingCheck: unknown }).stagingCheck).toEqual({ versionNamePattern: '-stg$' });
  });

  it('suggests slugs from names', () => {
    expect(slugFromName('  Démo Shop — Staging!! ')).toBe('demo-shop-staging');
    expect(slugFromName('x'.repeat(39) + ' y')).toBe('x'.repeat(39));
  });

  it('describes errors with field labels', () => {
    expect(describeError({ path: '/web/baseUrls/admin', message: 'host "a.com" is not in the allowed domains' })).toBe('Staging URL "admin": host "a.com" is not in the allowed domains');
    expect(describeError({ path: '/slug', message: 'A project with this slug exists.' })).toBe('Slug: A project with this slug exists.');
    expect(describeError({ path: '/', message: 'changed' })).toBe('changed');
  });
});
