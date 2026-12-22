// ProjectService (F1-01a, FR-01 US-PM-01..03): list, read, create, edit, archive and select projects.
// - Source of truth is apps/<slug>/app.yaml; the list is read from disk, not from the index.
// - Create builds the whole project in a hidden staging folder (apps/.new-<random>/) and then renames it
//   into place, so a half-created project never shows up and a failed create leaves nothing behind.
// - Writes of one project run on the shared per-project queue (approvals, editor saves), so they never
//   interleave. Edits carry the hash of the app.yaml the user opened; a changed file is a conflict.
// - Rules beyond the schema (blocked lists, Explore role, Android staging check, account pools) live in
//   projectRules.ts (F1-01b); errors block a save, warnings are returned with it.
import { randomBytes } from 'node:crypto';
import { DataFileError, FileStore } from '../fileStore';
import { assertUnchanged, ConflictError, currentHash, type ProjectQueue } from '../approvals/projectQueue';
import { decideHost } from '../guard/guardRules';
import { NewerSchemaError } from '../schemaVersionGate';
import { validateData, type DataInput, type DataOf, type SchemaError } from '../schemas';
import { isValidSlug } from '../../security/policy';
import { checkProjectRules, type RuleContext } from './projectRules';
import { checkReachable, type FetchLike, type Reachability } from './reachability';

export interface ProjectSummary {
  slug: string;
  name: string;
  platforms: ('web' | 'android')[];
  archived: boolean;
}
export interface ProjectProblem {
  slug: string;
  error: string;
}
export type SaveResult = { ok: true; slug: string; hash: string; warnings: SchemaError[] } | { ok: false; errors: SchemaError[]; warnings?: SchemaError[] };
export interface ValidateResult {
  errors: SchemaError[];
  warnings: SchemaError[];
  /** Only when asked for and only when there are no errors (never fetch a URL that failed a rule). */
  reachability: Reachability[];
}

export interface Selection {
  get: () => Promise<string | null>;
  set: (slug: string | null) => Promise<void>;
}

const STAGING_PREFIX = '.new-';

/** Empty files a new project starts with (FR-01 AC1). */
const TEMPLATE_FILES: [string, (s: number) => unknown, 'docManifest' | 'columns' | 'releaseManifest' | 'accounts' | 'bugsLocal'][] = [
  ['docs/prd/manifest.yaml', (v) => ({ schemaVersion: v, docType: 'prd', entries: [] }), 'docManifest'],
  ['docs/frs/manifest.yaml', (v) => ({ schemaVersion: v, docType: 'frs', entries: [] }), 'docManifest'],
  ['sheets/test-cases/manifest.yaml', (v) => ({ schemaVersion: v, docType: 'test-case-sheet', entries: [] }), 'docManifest'],
  ['sheets/test-cases/columns.yaml', (v) => ({ schemaVersion: v, mappings: [] }), 'columns'],
  ['sheets/bugs/manifest.yaml', (v) => ({ schemaVersion: v, docType: 'bug-sheet', entries: [] }), 'docManifest'],
  ['sheets/bugs/columns.yaml', (v) => ({ schemaVersion: v, mappings: [] }), 'columns'],
  ['release-notes/manifest.yaml', (v) => ({ schemaVersion: v, releases: [] }), 'releaseManifest'],
  ['accounts.yaml', (v) => ({ schemaVersion: v, accounts: [] }), 'accounts'],
  ['bugs-local.yaml', (v) => ({ schemaVersion: v, bugs: [] }), 'bugsLocal'],
];
/** Empty folders a new project starts with. */
const TEMPLATE_DIRS = ['release-notes/_incoming', 'knowledge', 'test-cases', 'tests', 'proposals'];

const errCode = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const fail = (path: string, message: string): SaveResult => ({ ok: false, errors: [{ path, message }] });

/** Schema check plus the rules FR-01 puts on a project. Without a context only the schema and the allowed-domain rule run. */
export function validateProject(input: unknown, ctx?: RuleContext): { ok: true; app: DataOf<'app'>; warnings: SchemaError[] } | { ok: false; errors: SchemaError[]; warnings: SchemaError[] } {
  const r = validateData('app', structuredClone(input));
  if (!r.ok) return { ...r, warnings: [] };
  const app = r.value;
  const errors: SchemaError[] = [];
  const web = app.web;
  if (web && app.platforms.includes('web')) {
    const rules = { allow: [...web.allowedDomains], deny: [] };
    const urls: [string, string][] = Object.entries(web.baseUrls).map(([k, u]) => [`/web/baseUrls/${k}`, u]);
    if (web.loginCheckUrl) urls.push(['/web/loginCheckUrl', web.loginCheckUrl]);
    for (const [p, u] of urls) {
      let host: string;
      try {
        host = new URL(u).hostname;
      } catch {
        errors.push({ path: p, message: 'is not a valid URL' });
        continue;
      }
      if (!decideHost(host, rules).allow) errors.push({ path: p, message: `host "${host}" is not in the allowed domains` });
    }
  }
  const rules = ctx ? checkProjectRules(app, ctx) : { errors: [], warnings: [] };
  errors.push(...rules.errors);
  return errors.length ? { ok: false, errors, warnings: rules.warnings } : { ok: true, app, warnings: rules.warnings };
}

export class ProjectService {
  constructor(
    private readonly store: () => FileStore,
    private readonly queue: ProjectQueue,
    private readonly selection: Selection,
    /** Called after a project's files changed (index.sync(project)). */
    private readonly onChanged: (slug: string) => void = () => undefined,
    private readonly fetchImpl?: FetchLike,
  ) {}

  /** Global blocked lists and, for an existing project, its accounts. */
  private async context(slug: string | null): Promise<RuleContext> {
    const store = this.store();
    const wb = await store.readData('workbench', 'workbench.yaml');
    let accounts: RuleContext['accounts'] = [];
    if (slug && isValidSlug(slug)) {
      try {
        accounts = (await store.readData('accounts', store.projectPath(slug, 'accounts.yaml'))).accounts;
      } catch (e) {
        if (errCode(e) !== 'ENOENT') throw e;
      }
    }
    return { blockedDomains: wb.blockedDomains, blockedPackages: wb.blockedPackages, accounts };
  }

  /** "Validate" (FR-01 AC6): every rule, plus a reachability check of the staging URLs when asked. */
  async validate(slug: string | null, input: unknown, reach: boolean): Promise<ValidateResult> {
    const v = validateProject(input, await this.context(slug));
    if (!v.ok) return { errors: v.errors, warnings: v.warnings, reachability: [] };
    const web = v.app.platforms.includes('web') ? v.app.web : undefined;
    if (!reach || !web) return { errors: [], warnings: v.warnings, reachability: [] };
    const reachability = await checkReachable(Object.entries(web.baseUrls).map(([name, url]) => ({ name, url })), this.fetchImpl);
    const warnings = [...v.warnings, ...reachability.filter((x) => !x.ok).map((x) => ({ path: `/web/baseUrls/${x.name}`, message: `staging is not reachable (${x.error ?? 'error'}); you can still save, runs check again` }))];
    return { errors: [], warnings, reachability };
  }

  /** Every project, plus folders whose app.yaml cannot be used. Archived projects are included. */
  async list(): Promise<{ projects: ProjectSummary[]; problems: ProjectProblem[]; selected: string | null }> {
    const store = this.store();
    const projects: ProjectSummary[] = [];
    const problems: ProjectProblem[] = [];
    for (const slug of await store.listDirs('apps')) {
      if (!isValidSlug(slug)) continue; // staging folders and anything not ours
      try {
        const app = await store.readData('app', store.projectPath(slug, 'app.yaml'));
        if (app.slug !== slug) problems.push({ slug, error: `app.yaml names the project "${app.slug}", but its folder is "${slug}"` });
        else projects.push({ slug, name: app.name, platforms: [...app.platforms], archived: app.archived });
      } catch (e) {
        if (errCode(e) === 'ENOENT') problems.push({ slug, error: 'app.yaml is missing' });
        else if (e instanceof NewerSchemaError) problems.push({ slug, error: 'app.yaml was saved by a newer QA Workbench' });
        else problems.push({ slug, error: e instanceof DataFileError ? `app.yaml is invalid: ${e.message}` : (e as Error).message });
      }
    }
    projects.sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
    const sel = await this.selection.get();
    const selected = projects.some((p) => p.slug === sel && !p.archived) ? sel : null;
    return { projects, problems, selected };
  }

  /** A project's app.yaml and the hash an edit must quote back. */
  async get(slug: string): Promise<{ app: DataOf<'app'>; hash: string }> {
    const store = this.store();
    const rel = store.projectPath(slug, 'app.yaml');
    const app = await store.readData('app', rel);
    const hash = await currentHash(store, rel);
    if (hash === null) throw new Error(`Project "${slug}" does not exist.`);
    return { app, hash };
  }

  /** New project from the template (FR-01 AC1/AC2). */
  async create(input: unknown): Promise<SaveResult> {
    const pre = validateProject(input); // schema only: gives the slug to queue on
    if (!pre.ok) return pre;
    return this.queue.run(pre.app.slug, async () => {
      // Every rule, inside the queue, so it sees the files the write will see.
      const v = validateProject(input, await this.context(null));
      if (!v.ok) return v;
      const app = { ...v.app, archived: false };
      const store = this.store();
      const target = store.projectPath(app.slug);
      if (await store.exists(target)) return fail('/slug', 'A project with this slug exists.');
      const staging = `apps/${STAGING_PREFIX}${randomBytes(6).toString('hex')}`;
      try {
        for (const [rel, make, kind] of TEMPLATE_FILES) await store.writeData(kind, `${staging}/${rel}`, make(1) as DataInput<typeof kind>);
        for (const d of TEMPLATE_DIRS) await store.ensureDir(`${staging}/${d}`);
        await store.writeData('app', `${staging}/app.yaml`, app as DataInput<'app'>);
        await store.renameDir(staging, target);
      } catch (e) {
        await store.removeDir(staging).catch(() => undefined);
        if ((e as Error).message.endsWith('already exists')) return fail('/slug', 'A project with this slug exists.');
        throw e;
      }
      this.onChanged(app.slug);
      return { ok: true, slug: app.slug, hash: (await currentHash(store, `${target}/app.yaml`)) ?? '', warnings: v.warnings };
    });
  }

  /** Saves an edited app.yaml. The slug cannot change; archiving has its own call. */
  async update(slug: string, input: unknown, expectedHash: string): Promise<SaveResult> {
    if (!isValidSlug(slug)) return fail('/slug', 'invalid project slug');
    const pre = validateProject(input);
    if (!pre.ok) return pre;
    if (pre.app.slug !== slug) return fail('/slug', 'The slug of an existing project cannot be changed.');
    return this.queue.run(slug, async () => {
      const v = validateProject(input, await this.context(slug));
      if (!v.ok) return v;
      const store = this.store();
      const rel = store.projectPath(slug, 'app.yaml');
      try {
        await assertUnchanged(store, rel, expectedHash);
      } catch (e) {
        if (e instanceof ConflictError) {
          return fail('/', e.actual === null ? 'This project no longer exists.' : 'app.yaml was changed since you opened it (another window or a synced copy). Reload it and edit again.');
        }
        throw e;
      }
      const current = await store.readData('app', rel);
      await store.writeData('app', rel, { ...v.app, archived: current.archived } as DataInput<'app'>);
      this.onChanged(slug);
      return { ok: true, slug, hash: (await currentHash(store, rel)) ?? '', warnings: v.warnings };
    });
  }

  /** Archive hides a project from the selector; no file is deleted (FR-01 US-PM-03). */
  async setArchived(slug: string, archived: boolean): Promise<void> {
    await this.queue.run(slug, async () => {
      const store = this.store();
      const rel = store.projectPath(slug, 'app.yaml');
      const app = await store.readData('app', rel);
      if (app.archived !== archived) {
        await store.writeData('app', rel, { ...app, archived } as DataInput<'app'>);
        this.onChanged(slug);
      }
    });
    if (archived && (await this.selection.get()) === slug) await this.selection.set(null);
  }

  /** Remembers the project chosen in the top bar (FR-01 US-PM-02); null clears it. */
  async select(slug: string | null): Promise<void> {
    if (slug !== null) {
      const { projects } = await this.list();
      const p = projects.find((x) => x.slug === slug);
      if (!p) throw new Error(`Project "${slug}" does not exist.`);
      if (p.archived) throw new Error(`Project "${slug}" is archived.`);
    }
    await this.selection.set(slug);
  }
}
