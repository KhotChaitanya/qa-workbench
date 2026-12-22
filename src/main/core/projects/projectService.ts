// ProjectService (F1-01a, FR-01 US-PM-01..03): list, read, create, edit, archive and select projects.
// - Source of truth is apps/<slug>/app.yaml; the list is read from disk, not from the index.
// - Create builds the whole project in a hidden staging folder (apps/.new-<random>/) and then renames it
//   into place, so a half-created project never shows up and a failed create leaves nothing behind.
// - Writes of one project run on the shared per-project queue (approvals, editor saves), so they never
//   interleave. Edits carry the hash of the app.yaml the user opened; a changed file is a conflict.
// - Deeper checks (blocked lists, Android staging check rules, reachability) are F1-01b.
import { randomBytes } from 'node:crypto';
import { DataFileError, FileStore } from '../fileStore';
import { assertUnchanged, ConflictError, currentHash, type ProjectQueue } from '../approvals/projectQueue';
import { decideHost } from '../guard/guardRules';
import { NewerSchemaError } from '../schemaVersionGate';
import { validateData, type DataInput, type DataOf, type SchemaError } from '../schemas';
import { isValidSlug } from '../../security/policy';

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
export type SaveResult = { ok: true; slug: string; hash: string } | { ok: false; errors: SchemaError[] };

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

/** Schema check plus the rules FR-01 puts on a project (staging hosts must be allowed domains). */
export function validateProject(input: unknown): { ok: true; app: DataOf<'app'> } | { ok: false; errors: SchemaError[] } {
  const r = validateData('app', structuredClone(input));
  if (!r.ok) return r;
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
  return errors.length ? { ok: false, errors } : { ok: true, app };
}

export class ProjectService {
  constructor(
    private readonly store: () => FileStore,
    private readonly queue: ProjectQueue,
    private readonly selection: Selection,
    /** Called after a project's files changed (index.sync(project)). */
    private readonly onChanged: (slug: string) => void = () => undefined,
  ) {}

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
    const v = validateProject(input);
    if (!v.ok) return v;
    const app = { ...v.app, archived: false };
    return this.queue.run(app.slug, async () => {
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
      return { ok: true, slug: app.slug, hash: (await currentHash(store, `${target}/app.yaml`)) ?? '' };
    });
  }

  /** Saves an edited app.yaml. The slug cannot change; archiving has its own call. */
  async update(slug: string, input: unknown, expectedHash: string): Promise<SaveResult> {
    if (!isValidSlug(slug)) return fail('/slug', 'invalid project slug');
    const v = validateProject(input);
    if (!v.ok) return v;
    if (v.app.slug !== slug) return fail('/slug', 'The slug of an existing project cannot be changed.');
    return this.queue.run(slug, async () => {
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
      return { ok: true, slug, hash: (await currentHash(store, rel)) ?? '' };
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
