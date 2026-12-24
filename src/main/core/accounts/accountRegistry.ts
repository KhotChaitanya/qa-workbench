// Test-account registry (F1-07, FRS FR-13 AC2/AC4/AC5): apps/<slug>/accounts.yaml lists the accounts;
// passwords live only in SecretStore under `secretRef` (acct:<slug>:<alias>) and never leave the main
// process: the page only learns whether a password is stored and readable.
// - Manual accounts (roles that cannot self-register, e.g. admin accounts from the app team) are entered
//   by the QA directly as `active` (AC5). Agent proposals and signup registration come in F2-15.
// - Every write runs on the per-project queue after a hash check of accounts.yaml (ConflictError).
// - Passwords are test-only staging credentials (user decision, 18 Dec 2026); they are kept exactly as
//   typed (no trimming), one line, 1-200 characters.
import { createHash } from 'node:crypto';
import { DataFileError, type FileStore } from '../fileStore';
import { assertUnchanged, ConflictError, currentHash, type ProjectQueue } from '../approvals/projectQueue';
import { SECRET_REF_RE, SecretUnavailableError, type SecretStatus, type SecretStore } from '../secrets/secretStore';
import type { DataOf } from '../schemas';

export const ACCOUNTS_FILE = 'accounts.yaml';
export const MAX_ACCOUNTS = 500;
const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

type Account = DataOf<'accounts'>['accounts'][number];
export type AccountStatus = Account['status'];
/** `none`: the account has no password yet (proposed, approved). */
export type PasswordState = SecretStatus | 'none';

export interface AccountView {
  alias: string;
  email: string;
  role: string;
  purpose: string | null;
  testCases: string[];
  status: AccountStatus;
  source: 'agent' | 'manual';
  createdAt: string;
  password: PasswordState;
}

export interface AccountsList {
  accounts: AccountView[];
  /** sha256 of accounts.yaml (null: no file yet); send back with every change. */
  hash: string | null;
  /** The project's web roles; when not empty, a new account must use one of them. */
  roles: string[];
}

export type AccountResult = { ok: true; list: AccountsList } | { ok: false; conflict: boolean; errors: string[] };

export interface NewAccount {
  alias?: string;
  email: string;
  role: string;
  purpose?: string;
  password: string;
}

class AccountInputError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join(' '));
  }
}

/** SecretStore reference of an account's password; a long slug + alias is shortened with a hash. */
export function secretRefFor(slug: string, alias: string): string {
  const ref = `acct:${slug}:${alias}`;
  if (SECRET_REF_RE.test(ref)) return ref;
  const room = 80 - `acct:${slug}:`.length;
  return `acct:${slug}:${createHash('sha256').update(alias).digest('hex').slice(0, room)}`;
}

export function passwordProblem(pw: string): string | null {
  if (pw.length < 1) return 'Enter the password.';
  if (pw.length > 200) return 'The password must be at most 200 characters.';
  if (/\p{Cc}/u.test(pw)) return 'The password must be one line (no tabs or line breaks).';
  return null;
}

/** Next free `<role>-NN` alias. */
export function nextAlias(role: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n++) {
    const a = `${role.slice(0, 36)}-${String(n).padStart(2, '0')}`;
    if (!taken.has(a)) return a;
  }
}

const usable = (a: Account) => a.status !== 'retired' && a.status !== 'rejected';

export class AccountRegistry {
  constructor(
    private readonly store: () => FileStore,
    private readonly queue: ProjectQueue,
    private readonly secrets: SecretStore,
    /** Called after accounts.yaml changed (index.sync(project)). */
    private readonly onChanged: (slug: string) => void = () => undefined,
  ) {}

  async list(slug: string): Promise<AccountsList> {
    const store = this.store();
    const rel = store.projectPath(slug, ACCOUNTS_FILE);
    const roles = (await store.readData('app', store.projectPath(slug, 'app.yaml'))).web?.roles ?? [];
    const accounts = await this.read(store, rel);
    const views = await Promise.all(accounts.map(async (a) => this.view(a)));
    return { accounts: views, hash: await currentHash(store, rel), roles: [...roles] };
  }

  /** Manual account (AC5): status `active`, source `manual`, password stored encrypted. */
  add(slug: string, expectedHash: string | null, input: NewAccount): Promise<AccountResult> {
    return this.change(slug, expectedHash, async (accounts, roles) => {
      const errors: string[] = [];
      const role = input.role.trim();
      if (!ROLE_RE.test(role)) errors.push('Choose a role (lower-case letters, digits, - or _).');
      else if (roles.length && !roles.includes(role)) errors.push(`Role "${role}" is not one of this project's roles (${roles.join(', ')}). Add it to the project first.`);
      const email = input.email.trim();
      if (email.length > 254 || !EMAIL_RE.test(email)) errors.push('Enter the account email address.');
      else if (accounts.some((a) => usable(a) && a.email.toLowerCase() === email.toLowerCase())) errors.push(`${email} is already in the registry.`);
      const taken = new Set(accounts.map((a) => a.alias));
      const alias = input.alias?.trim().toLowerCase() || (ROLE_RE.test(role) ? nextAlias(role, taken) : '');
      if (input.alias?.trim() && !ALIAS_RE.test(alias)) errors.push('The alias may use lower-case letters, digits, - and _ (up to 40).');
      else if (taken.has(alias)) errors.push(`The alias "${alias}" is already used (also by retired accounts).`);
      const purpose = input.purpose?.trim() ?? '';
      if (purpose.length > 500) errors.push('The purpose must be at most 500 characters.');
      const pw = passwordProblem(input.password);
      if (pw) errors.push(pw);
      if (accounts.length >= MAX_ACCOUNTS) errors.push(`A project can list at most ${MAX_ACCOUNTS} accounts.`);
      if (errors.length) throw new AccountInputError(errors);
      const ref = secretRefFor(slug, alias);
      const account: Account = { alias, email, role, ...(purpose ? { purpose } : {}), testCases: [], status: 'active', secretRef: ref, createdAt: new Date().toISOString(), source: 'manual' };
      return { accounts: [...accounts, account], before: () => this.secrets.set(ref, input.password), undo: () => this.secrets.delete(ref) };
    });
  }

  /** Email (manual accounts only: an agent account was registered with its email) and purpose. */
  edit(slug: string, expectedHash: string | null, alias: string, input: { email: string; purpose: string }): Promise<AccountResult> {
    return this.change(slug, expectedHash, async (accounts) => {
      const a = find(accounts, alias);
      const errors: string[] = [];
      const email = input.email.trim();
      if (email !== a.email) {
        if (a.source !== 'manual') errors.push('The email of an account the app registered cannot be changed; retire it and add a new one.');
        else if (email.length > 254 || !EMAIL_RE.test(email)) errors.push('Enter the account email address.');
        else if (accounts.some((b) => b !== a && usable(b) && b.email.toLowerCase() === email.toLowerCase())) errors.push(`${email} is already in the registry.`);
      }
      const purpose = input.purpose.trim();
      if (purpose.length > 500) errors.push('The purpose must be at most 500 characters.');
      if (!usable(a)) errors.push(`A ${a.status} account cannot be changed.`);
      if (errors.length) throw new AccountInputError(errors);
      const { purpose: _old, ...rest } = a;
      void _old;
      const next: Account = { ...rest, email, ...(purpose ? { purpose } : {}) };
      return { accounts: accounts.map((b) => (b === a ? next : b)) };
    });
  }

  /** New or re-entered password (AC4: asked again when the stored one cannot be decrypted). */
  setPassword(slug: string, expectedHash: string | null, alias: string, password: string): Promise<AccountResult> {
    return this.change(slug, expectedHash, async (accounts) => {
      const a = find(accounts, alias);
      const errors: string[] = [];
      if (a.status !== 'active' && a.status !== 'created') errors.push(`A ${a.status} account has no password to set.`);
      const pw = passwordProblem(password);
      if (pw) errors.push(pw);
      if (errors.length) throw new AccountInputError(errors);
      const ref = a.secretRef ?? secretRefFor(slug, a.alias);
      const next = a.secretRef ? accounts : accounts.map((b) => (b === a ? { ...a, secretRef: ref } : b));
      return { accounts: next, before: () => this.secrets.set(ref, password) };
    });
  }

  /** Retired accounts stay listed (their alias and email stay taken); the stored password is deleted. */
  retire(slug: string, expectedHash: string | null, alias: string): Promise<AccountResult> {
    return this.change(slug, expectedHash, async (accounts) => {
      const a = find(accounts, alias);
      if (!usable(a)) throw new AccountInputError([`The account is already ${a.status}.`]);
      const { secretRef, ...rest } = a;
      return { accounts: accounts.map((b) => (b === a ? { ...rest, status: 'retired' as const } : b)), after: secretRef ? () => this.secrets.delete(secretRef) : undefined };
    });
  }

  private async view(a: Account): Promise<AccountView> {
    return {
      alias: a.alias,
      email: a.email,
      role: a.role,
      purpose: a.purpose ?? null,
      testCases: [...(a.testCases ?? [])],
      status: a.status,
      source: a.source,
      createdAt: a.createdAt,
      password: a.secretRef ? await this.secrets.status(a.secretRef) : 'none',
    };
  }

  private async read(store: FileStore, rel: string): Promise<Account[]> {
    try {
      return [...(await store.readData('accounts', rel)).accounts];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }

  /**
   * Runs one change on the project queue: hash check, `plan` (validation), `before` (store the password),
   * write accounts.yaml (`undo` if that fails), `after` (delete a password no longer referenced).
   */
  private async change(
    slug: string,
    expectedHash: string | null,
    plan: (accounts: Account[], roles: string[]) => Promise<{ accounts: Account[]; before?: () => Promise<void>; undo?: () => Promise<void>; after?: () => Promise<void> }>,
  ): Promise<AccountResult> {
    try {
      await this.queue.run(slug, async () => {
        const store = this.store();
        const rel = store.projectPath(slug, ACCOUNTS_FILE);
        const roles = (await store.readData('app', store.projectPath(slug, 'app.yaml'))).web?.roles ?? [];
        await assertUnchanged(store, rel, expectedHash);
        const p = await plan(await this.read(store, rel), [...roles]);
        await p.before?.();
        try {
          await store.writeData('accounts', rel, { schemaVersion: 1, accounts: p.accounts });
        } catch (e) {
          await p.undo?.().catch(() => undefined);
          throw e;
        }
        this.onChanged(slug);
        await p.after?.().catch(() => undefined); // an orphaned encrypted file is harmless; the registry is the truth
      });
      return { ok: true, list: await this.list(slug) };
    } catch (e) {
      if (e instanceof ConflictError) return { ok: false, conflict: true, errors: ['accounts.yaml was changed since it was opened. Reload to see the current list.'] };
      if (e instanceof AccountInputError) return { ok: false, conflict: false, errors: e.errors };
      if (e instanceof SecretUnavailableError) return { ok: false, conflict: false, errors: [e.message] };
      if (e instanceof DataFileError) return { ok: false, conflict: false, errors: e.errors.map((x) => `${x.path} ${x.message}`) };
      throw e;
    }
  }
}

function find(accounts: Account[], alias: string): Account {
  const a = accounts.find((x) => x.alias === alias);
  if (!a) throw new AccountInputError([`No account "${alias}" in this project.`]);
  return a;
}
