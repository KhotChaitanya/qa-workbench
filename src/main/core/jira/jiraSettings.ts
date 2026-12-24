// Jira connection settings (F1-06b, FRS FR-17 AC2; design §3.8 "Jira token").
// - Site URL and email are per machine (each QA signs in with their own Atlassian account):
//   userData/jira.json. The API token is a real personal credential: SecretStore (safeStorage), ref
//   JIRA_TOKEN_REF. No IPC returns it; the renderer can only send a new one (write-only) or clear it.
// - "Test connection" calls GET <site>/rest/api/3/myself with Basic auth from the main process only.
//   Redirects are not followed (the token is never sent to another address); the answer is reduced to
//   the account's display name; neither the token nor the response body is logged.
// - JiraAdapter (F2-18a) reuses `connection()` for its calls.
import type { FileStore } from '../fileStore';
import type { SecretStore } from '../secrets/secretStore';
import type { DataOf } from '../schemas';

export const JIRA_TOKEN_REF = 'jira:token';
const JIRA_FILE = 'jira.json';
const TEST_TIMEOUT_MS = 15_000;

export interface JiraSettingsView {
  siteUrl: string | null;
  email: string | null;
  token: 'ok' | 'missing' | 'unreadable';
  /** Why the stored token cannot be used (from SecretStore), shown with a request to enter it again. */
  tokenProblem: string | null;
}

export type JiraTest = { ok: true; displayName: string | null } | { ok: false; error: string };

/** "https://team.atlassian.net/" -> "https://team.atlassian.net"; null plus a reason when not usable. */
export function normalizeSite(input: string): { site: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return { error: 'Enter the Jira site address, e.g. https://yourteam.atlassian.net' };
  }
  if (u.protocol !== 'https:') return { error: 'The Jira site address must start with https://' };
  if (u.username || u.password) return { error: 'The Jira site address must not contain a user name or password.' };
  if (u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return { error: 'Enter only the site address, e.g. https://yourteam.atlassian.net (no path).' };
  if (!u.hostname.includes('.')) return { error: 'Enter the full site address, e.g. https://yourteam.atlassian.net' };
  return { site: u.origin };
}

export function emailProblem(email: string): string | null {
  return email.length <= 254 && /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(email) ? null : 'Enter the email address of your Atlassian account.';
}

export function tokenProblem(token: string): string | null {
  return token.length >= 1 && token.length <= 2000 && !/[\s\p{Cc}]/u.test(token) ? null : 'The API token must be one line without spaces (paste it as created at id.atlassian.com).';
}

/** Readable result of GET /rest/api/3/myself. Never includes the token or the response body. */
export function classifyTest(status: number, site: string, location: string | null, body: unknown): JiraTest {
  if (status === 200) {
    const name = (body as { displayName?: unknown } | null)?.displayName;
    return { ok: true, displayName: typeof name === 'string' ? name.slice(0, 100) : null };
  }
  if (status >= 300 && status < 400) {
    let to: string | null = null;
    try {
      const u = new URL(location ?? '', site);
      if (u.protocol === 'https:' && u.origin !== site) to = u.origin;
    } catch {
      /* unusable Location */
    }
    return { ok: false, error: to ? `Jira sent the request to another address. If that is your site, use ${to}` : 'Jira redirected the request; check the site address.' };
  }
  if (status === 401) return { ok: false, error: 'Jira did not accept the email and API token. Check both, or create a new token at id.atlassian.com.' };
  if (status === 403) return { ok: false, error: 'Jira refused access (403). Sign in to Jira once in a browser (a CAPTCHA may be pending), then test again.' };
  if (status === 404) return { ok: false, error: 'No Jira REST API at this address. Use the site address, e.g. https://yourteam.atlassian.net' };
  if (status === 429) return { ok: false, error: 'Jira is limiting requests right now. Wait a minute, then test again.' };
  if (status >= 500) return { ok: false, error: `Jira had a server error (HTTP ${status}). Try again later.` };
  return { ok: false, error: `Unexpected answer from Jira (HTTP ${status}).` };
}

export class JiraSettings {
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    /** FileStore on userData. */
    private readonly userStore: FileStore,
    private readonly secrets: SecretStore,
    private readonly o: { fetch?: typeof fetch } = {},
  ) {}

  async get(): Promise<JiraSettingsView> {
    const cfg = await this.config();
    const t = await this.secrets.get(JIRA_TOKEN_REF);
    return { siteUrl: cfg?.siteUrl ?? null, email: cfg?.email ?? null, token: t.state, tokenProblem: t.state === 'unreadable' ? t.reason : null };
  }

  /** Saves site and email; a token is replaced only when one is given. */
  async save(input: { siteUrl: string; email: string; token?: string }): Promise<{ ok: true; view: JiraSettingsView } | { ok: false; errors: string[] }> {
    const errors: string[] = [];
    const site = normalizeSite(input.siteUrl);
    if ('error' in site) errors.push(site.error);
    const email = input.email.trim();
    const e = emailProblem(email);
    if (e) errors.push(e);
    const token = input.token?.trim();
    if (token !== undefined && token !== '') {
      const t = tokenProblem(token);
      if (t) errors.push(t);
    }
    if (errors.length || 'error' in site) return { ok: false, errors };
    if (token) await this.secrets.set(JIRA_TOKEN_REF, token); // throws SecretUnavailableError when the OS store is unavailable
    await this.serial(() => this.userStore.writeData('jiraConfig', JIRA_FILE, { schemaVersion: 1, siteUrl: site.site, email }));
    return { ok: true, view: await this.get() };
  }

  /** Forgets site, email and token. */
  async clear(): Promise<JiraSettingsView> {
    await this.secrets.delete(JIRA_TOKEN_REF);
    await this.serial(() => this.userStore.removeFile(JIRA_FILE));
    return this.get();
  }

  /** Site, email and token for main-process calls (JiraAdapter); null with a reason when incomplete. */
  async connection(): Promise<{ site: string; email: string; token: string } | { error: string }> {
    const cfg = await this.config();
    if (!cfg) return { error: 'Jira is not set up. Enter the site, email and API token in Settings.' };
    const t = await this.secrets.get(JIRA_TOKEN_REF);
    if (t.state === 'missing') return { error: 'No Jira API token is stored. Enter it in Settings.' };
    if (t.state === 'unreadable') return { error: `The stored Jira API token cannot be used: ${t.reason}.` };
    return { site: cfg.siteUrl, email: cfg.email, token: t.value };
  }

  /** "Test connection": GET /rest/api/3/myself (FR-17 AC2). */
  async test(): Promise<JiraTest> {
    const c = await this.connection();
    if ('error' in c) return { ok: false, error: c.error };
    const f = this.o.fetch ?? fetch;
    let res: Response;
    try {
      res = await f(`${c.site}/rest/api/3/myself`, {
        method: 'GET',
        redirect: 'manual',
        headers: { Authorization: `Basic ${Buffer.from(`${c.email}:${c.token}`).toString('base64')}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = (e as Error).name === 'TimeoutError';
      return { ok: false, error: timeout ? `${c.site} did not answer within ${TEST_TIMEOUT_MS / 1000} s. Check the network or VPN.` : `Cannot reach ${c.site}. Check the address, the network or VPN.` };
    }
    const body = res.status === 200 ? await res.json().catch(() => null) : null;
    if (res.status !== 200) await res.body?.cancel().catch(() => undefined);
    return classifyTest(res.status, c.site, res.headers.get('location'), body);
  }

  private async config(): Promise<DataOf<'jiraConfig'> | null> {
    try {
      return await this.userStore.readData('jiraConfig', JIRA_FILE);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writes.then(fn);
    this.writes = task.catch(() => undefined);
    return task;
  }
}
