// Form model for app.yaml (F1-01a). The form edits a copy of the project's app.yaml, so fields the
// form does not show (componentMap, sessionMode, lastCommit, ...) are kept as they are.
// The main process validates the result; this file only converts between the form and the object.

type Obj = Record<string, unknown>;

export interface BaseUrlRow {
  key: string;
  url: string;
}

export interface ProjectFormModel {
  name: string;
  slug: string;
  web: boolean;
  android: boolean;
  baseUrls: BaseUrlRow[];
  allowedDomains: string;
  thirdParty: string;
  loginType: 'password' | 'otp' | 'sso' | 'custom';
  roles: string;
  loginCheckUrl: string;
  loggedInSelector: string;
  exploreRole: string;
  sessionMode: 'per-consumer' | 'single-session';
  sessionTtlMin: string;
  sessionStorageAuth: boolean;
  packageName: string;
  launchActivity: string;
  versionNamePattern: string;
  launchSelector: string;
  launchText: string;
  strictProxy: boolean;
  jiraProjectKey: string;
  jiraIssueType: string;
  repoUrl: string;
  branch: string;
}

export const LOGIN_TYPES = ['password', 'otp', 'sso', 'custom'] as const;

const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): string => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').join('\n') : '');
/** Words separated by commas, spaces or new lines. */
export const splitList = (s: string, lower = true): string[] => [...new Set(s.split(/[\s,]+/).map((x) => (lower ? x.trim().toLowerCase() : x.trim())).filter(Boolean))];

/** Slug suggested from the project name: lower case, a-z 0-9 and hyphens, at most 40 characters. */
export function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '') // accents split off by NFKD: "é" -> "e"
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

export function emptyForm(): ProjectFormModel {
  return {
    name: '', slug: '', web: true, android: false,
    baseUrls: [{ key: 'main', url: '' }], allowedDomains: '', thirdParty: '', loginType: 'password', roles: '', loginCheckUrl: '', loggedInSelector: '',
    exploreRole: '', sessionMode: 'per-consumer', sessionTtlMin: '60', sessionStorageAuth: false,
    packageName: '', launchActivity: '', versionNamePattern: '', launchSelector: '', launchText: '', strictProxy: false,
    jiraProjectKey: '', jiraIssueType: '', repoUrl: '', branch: '',
  };
}

export function formFromApp(app: Obj): ProjectFormModel {
  const web = obj(app['web']);
  const android = obj(app['android']);
  const staging = obj(android['stagingCheck']);
  const launch = obj(staging['launchCheck']);
  const jira = obj(app['jira']);
  const source = obj(app['source']);
  const platforms = Array.isArray(app['platforms']) ? app['platforms'] : [];
  const urls = Object.entries(obj(web['baseUrls'])).map(([key, url]) => ({ key, url: str(url) }));
  const lt = str(web['loginType']);
  return {
    name: str(app['name']),
    slug: str(app['slug']),
    web: platforms.includes('web'),
    android: platforms.includes('android'),
    baseUrls: urls.length ? urls : [{ key: 'main', url: '' }],
    allowedDomains: list(web['allowedDomains']),
    thirdParty: list(web['thirdParty']),
    loginType: (LOGIN_TYPES as readonly string[]).includes(lt) ? (lt as ProjectFormModel['loginType']) : 'password',
    roles: list(web['roles']),
    loginCheckUrl: str(web['loginCheckUrl']),
    loggedInSelector: str(web['loggedInSelector']),
    exploreRole: str(web['exploreRole']),
    sessionMode: web['sessionMode'] === 'single-session' ? 'single-session' : 'per-consumer',
    sessionTtlMin: typeof web['sessionTtlMin'] === 'number' ? String(web['sessionTtlMin']) : '60',
    sessionStorageAuth: web['sessionStorageAuth'] === true,
    packageName: str(android['packageName']),
    launchActivity: str(android['launchActivity']),
    versionNamePattern: str(staging['versionNamePattern']),
    launchSelector: str(launch['selector']),
    launchText: str(launch['text']),
    strictProxy: android['strictProxy'] === true,
    jiraProjectKey: str(jira['projectKey']),
    jiraIssueType: str(jira['issueType']),
    repoUrl: str(source['repoUrl']),
    branch: str(source['branch']),
  };
}

/** Sets `key` to the trimmed value, or removes it when the value is blank. */
function put(o: Obj, key: string, value: string): void {
  const v = value.trim();
  if (v) o[key] = v;
  else delete o[key];
}

/** app.yaml object from the form, on top of the original (null for a new project). */
export function appFromForm(f: ProjectFormModel, original: Obj | null): Obj {
  const app: Obj = original ? structuredClone(original) : { schemaVersion: 1 };
  app['name'] = f.name.trim();
  app['slug'] = f.slug.trim();
  app['platforms'] = [...(f.web ? ['web'] : []), ...(f.android ? ['android'] : [])];

  if (f.web) {
    const web = { ...obj(app['web']) };
    web['baseUrls'] = Object.fromEntries(f.baseUrls.filter((r) => r.key.trim() || r.url.trim()).map((r) => [r.key.trim().toLowerCase(), r.url.trim()]));
    web['allowedDomains'] = splitList(f.allowedDomains);
    web['thirdParty'] = splitList(f.thirdParty);
    web['loginType'] = f.loginType;
    web['roles'] = splitList(f.roles);
    put(web, 'loginCheckUrl', f.loginCheckUrl);
    put(web, 'loggedInSelector', f.loggedInSelector);
    put(web, 'exploreRole', f.exploreRole.toLowerCase());
    web['sessionMode'] = f.sessionMode;
    web['sessionStorageAuth'] = f.sessionStorageAuth;
    // A number when it is one; otherwise sent as typed so the main process reports it.
    const ttl = f.sessionTtlMin.trim();
    if (ttl === '') delete web['sessionTtlMin'];
    else web['sessionTtlMin'] = /^\d+$/.test(ttl) ? Number(ttl) : ttl;
    app['web'] = web;
  } else delete app['web'];

  if (f.android) {
    const android = { ...obj(app['android']) };
    put(android, 'packageName', f.packageName);
    put(android, 'launchActivity', f.launchActivity);
    const staging = { ...obj(android['stagingCheck']) };
    put(staging, 'versionNamePattern', f.versionNamePattern);
    if (f.launchSelector.trim()) {
      const launch = { ...obj(staging['launchCheck']) };
      put(launch, 'selector', f.launchSelector);
      put(launch, 'text', f.launchText);
      staging['launchCheck'] = launch;
    } else delete staging['launchCheck'];
    android['stagingCheck'] = staging;
    android['strictProxy'] = f.strictProxy;
    app['android'] = android;
  } else delete app['android'];

  if (f.jiraProjectKey.trim() || f.jiraIssueType.trim()) {
    const jira = { ...obj(app['jira']) };
    put(jira, 'projectKey', f.jiraProjectKey.toUpperCase());
    put(jira, 'issueType', f.jiraIssueType);
    app['jira'] = jira;
  } else delete app['jira'];

  if (f.repoUrl.trim() || f.branch.trim()) {
    const source = { ...obj(app['source']) };
    put(source, 'repoUrl', f.repoUrl);
    put(source, 'branch', f.branch);
    app['source'] = source;
  } else delete app['source'];

  return app;
}

const LABELS: [RegExp, string][] = [
  [/^\/name/, 'Name'],
  [/^\/slug/, 'Slug'],
  [/^\/platforms/, 'Platforms'],
  [/^\/web\/baseUrls\/?(.*)/, 'Staging URL'],
  [/^\/web\/allowedDomains/, 'Allowed domains'],
  [/^\/web\/thirdParty/, 'Third-party domains'],
  [/^\/web\/roles/, 'Roles'],
  [/^\/web\/loginCheckUrl/, 'Login check URL'],
  [/^\/web\/loggedInSelector/, 'Logged-in selector'],
  [/^\/web\/exploreRole/, 'Explore role'],
  [/^\/web\/sessionTtlMin/, 'Session lifetime'],
  [/^\/web/, 'Web'],
  [/^\/android\/packageName/, 'Package name'],
  [/^\/android\/launchActivity/, 'Launch activity'],
  [/^\/android\/stagingCheck\/versionNamePattern/, 'Staging version pattern'],
  [/^\/android\/stagingCheck/, 'Staging check'],
  [/^\/android\/strictProxy/, 'Strict proxy mode'],
  [/^\/android/, 'Android'],
  [/^\/jira/, 'Jira'],
  [/^\/source/, 'Source repository'],
];

/** Readable form of a validation error from the main process. */
export function describeError(e: { path: string; message: string }): string {
  for (const [re, label] of LABELS) {
    const m = re.exec(e.path);
    if (m) return `${label}${m[1] ? ` "${m[1]}"` : ''}: ${e.message}`;
  }
  return e.path === '/' ? e.message : `${e.path}: ${e.message}`;
}
