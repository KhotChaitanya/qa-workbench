// Project rules beyond the app.yaml schema (F1-01b; FRS FR-01 AC6, BR-01, FR-12 AC4, FR-13 AC8,
// FR-15 AC9/AC10; design §3.2, §3.13). Pure functions: errors block the save, warnings do not.
import { decideHost, parseEntry } from '../guard/guardRules';
import type { DataOf, SchemaError } from '../schemas';

export interface RuleContext {
  /** Global production lists from workbench.yaml. */
  blockedDomains: readonly string[];
  blockedPackages: readonly string[];
  /** The project's accounts (accounts.yaml); empty for a new project. */
  accounts: readonly { role: string; status: string; alias: string }[];
}

export interface RuleResult {
  errors: SchemaError[];
  warnings: SchemaError[];
}

type Entry = NonNullable<ReturnType<typeof parseEntry>>;
const under = (host: string, parent: string) => host.endsWith(`.${parent}`);

/** Every host the allow entry can reach is blocked by this entry. */
function insideBlocked(a: Entry, b: Entry): boolean {
  if (b.wildcard) return under(a.host, b.host) || (a.wildcard && a.host === b.host);
  return !a.wildcard && a.host === b.host;
}

/** The allow entry is a wildcard that also covers some blocked hosts (the guard still denies them). */
function coversBlocked(a: Entry, b: Entry): boolean {
  // "*.x" never matches "x" itself (guard rule), so only names below it count.
  return a.wildcard && under(b.host, a.host) && !insideBlocked(a, b);
}

const show = (e: Entry) => (e.wildcard ? `*.${e.host}` : e.host);

/** A plain production-looking version a staging pattern must not match on its own. */
const PLAIN_VERSIONS = ['1.2.3', '10.0', '2.14.0 (1234)'];

export function checkProjectRules(app: DataOf<'app'>, ctx: RuleContext): RuleResult {
  const errors: SchemaError[] = [];
  const warnings: SchemaError[] = [];
  const blocked = ctx.blockedDomains.map(parseEntry).filter((e): e is Entry => e !== null);

  const web = app.platforms.includes('web') ? app.web : undefined;
  if (web) {
    // No production domain in the project (BR-01, FRS FR-01 / guard AC).
    for (const field of ['allowedDomains', 'thirdParty'] as const) {
      web[field].forEach((raw, i) => {
        const a = parseEntry(raw);
        if (!a) return;
        const hit = blocked.find((b) => insideBlocked(a, b));
        if (hit) errors.push({ path: `/web/${field}/${i}`, message: `"${raw}" is a production domain (blocked by "${show(hit)}" in Settings)` });
        else {
          const covered = blocked.filter((b) => coversBlocked(a, b)).map(show);
          if (covered.length) warnings.push({ path: `/web/${field}/${i}`, message: `"${raw}" also covers production ${covered.join(', ')}; those stay blocked` });
        }
      });
    }
    const urls: [string, string][] = Object.entries(web.baseUrls).map(([k, u]) => [`/web/baseUrls/${k}`, u]);
    if (web.loginCheckUrl) urls.push(['/web/loginCheckUrl', web.loginCheckUrl]);
    for (const [p, u] of urls) {
      let host: string;
      try {
        host = new URL(u).hostname;
      } catch {
        continue; // reported by the allowed-domain check
      }
      if (decideHost(host, { allow: [host], deny: [...ctx.blockedDomains] }).reason === 'denied') errors.push({ path: p, message: `host "${host}" is a production domain (blocked in Settings)` });
    }

    // Explore runs as a low-privilege role of this project (FR-12 AC4, requirements G-17).
    if (!web.exploreRole) errors.push({ path: '/web/exploreRole', message: 'choose the low-privilege role Explore runs as' });
    else if (!web.roles.includes(web.exploreRole)) errors.push({ path: '/web/exploreRole', message: `"${web.exploreRole}" is not one of the roles` });

    // Accounts per role (FR-13 AC8): pools matter for single-session apps. Accounts arrive in F1-07.
    const active = new Map<string, number>();
    for (const a of ctx.accounts) if (a.status === 'active') active.set(a.role, (active.get(a.role) ?? 0) + 1);
    for (const role of web.roles) {
      const n = active.get(role) ?? 0;
      if (n === 0) warnings.push({ path: '/web/roles', message: `role "${role}" has no active test account yet; runs that need it will not start` });
      else if (web.sessionMode === 'single-session' && n === 1) {
        warnings.push({ path: '/web/roles', message: `role "${role}" has one active account: in single-session mode runs use one worker and AI/Explore wait for that role; add accounts to make a pool` });
      }
    }
    const orphans = [...new Set(ctx.accounts.filter((a) => a.status !== 'retired' && a.status !== 'rejected' && !web.roles.includes(a.role)).map((a) => a.role))];
    if (orphans.length) warnings.push({ path: '/web/roles', message: `accounts use roles that are not in the list: ${orphans.join(', ')}` });
  }

  const android = app.platforms.includes('android') ? app.android : undefined;
  if (android) {
    // FR-15 AC10: production packages cannot be saved.
    const pkg = android.packageName.toLowerCase();
    if (ctx.blockedPackages.some((b) => b.toLowerCase() === pkg)) errors.push({ path: '/android/packageName', message: `"${android.packageName}" is a production app (blocked in Settings)` });

    // FR-15 AC9 / design §3.13: the staging check must actually tell staging from production.
    const sc = android.stagingCheck;
    if (sc.versionNamePattern !== undefined) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(sc.versionNamePattern);
      } catch (e) {
        errors.push({ path: '/android/stagingCheck/versionNamePattern', message: `is not a valid pattern: ${(e as Error).message}` });
      }
      const pattern = re;
      if (pattern?.test('')) errors.push({ path: '/android/stagingCheck/versionNamePattern', message: 'matches any version (even an empty one), so it cannot recognise a staging build' });
      else if (pattern && PLAIN_VERSIONS.some((v) => pattern.test(v))) warnings.push({ path: '/android/stagingCheck/versionNamePattern', message: 'also matches a plain version such as 1.2.3, so it may accept a production build' });
    }
    if (!sc.versionNamePattern && sc.launchCheck && !android.strictProxy) {
      errors.push({ path: '/android/strictProxy', message: 'when the launch check is the only staging check, strict proxy mode must be on' });
    }
    if (!sc.versionNamePattern && !sc.launchCheck) errors.push({ path: '/android/stagingCheck', message: 'needs a version pattern or a launch check' });
  }
  // FR-04 AC2: repository credentials are never stored; git uses the user's credential helper or SSH key.
  if (app.source && /^https:\/\/[^/?#]*@/.test(app.source.repoUrl)) {
    errors.push({ path: '/source/repoUrl', message: 'contains a user name or password; remove it (git signs in with your credential helper or SSH key)' });
  }
  return { errors, warnings };
}
