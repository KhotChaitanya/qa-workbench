// Release notes (F1-04, FRS FR-03 US-RN-01): one folder per release with a manifest entry.
// - Folder `<YYYY-MM-DD>_<label>` (AC1); the label is free text and is made safe for the folder name.
//   The note file goes to `<folder>/raw/<file>`; later AI output (delta.yaml, test-impact.md) goes next to it.
// - Notes received before deployment live in `release-notes/_incoming/<folder>` with status `incoming`
//   (AC3). "Deployed to staging" moves the folder up to `release-notes/<folder>`, renamed when the
//   actual staging date differs from the planned one. Nothing goes back to `incoming`.
// - Exactly one release is `on-staging` (AC4): putting another one on staging needs `confirmPrevious`
//   (the UI asks first), and the previous one becomes `released` in the same manifest write.
// - A hotfix names its parent: an existing release that is not `incoming`. The parent is fixed at
//   creation, so parent chains cannot loop.
// - Writes run on the per-project queue; a damaged manifest is reported and never overwritten. If the
//   manifest write fails, the new folder is removed (add) or moved back (status change).
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import { DataFileError, type FileStore } from '../fileStore';
import type { ProjectQueue } from '../approvals/projectQueue';
import type { DataOf } from '../schemas';
import { checkContent, IntakeError, readPickedFile, safeFileName } from '../docs/documentIntake';

export type Release = DataOf<'releaseManifest'>['releases'][number];
export type ReleaseStatus = Release['status'];
export type NoteType = Release['noteType'];

export interface ReleaseView extends Release {
  /** Project-relative folder of the release (under _incoming/ while incoming). */
  location: string;
  /** Note files in <location>/raw/. */
  files: string[];
}

export interface AddRequest {
  slug: string;
  label: string;
  /** Planned date while incoming, else the date it reached staging (YYYY-MM-DD). */
  stagingDeployedOn: string;
  buildLabel?: string;
  /** `released` records an older release after the fact. */
  status: 'incoming' | 'on-staging' | 'released';
  noteType: NoteType;
  parent?: string;
  jiraFixVersion?: string;
  /** Required when another release is on staging and this one goes on staging: that one becomes released. */
  confirmPrevious?: boolean;
}

export interface StatusRequest {
  slug: string;
  id: string;
  status: Exclude<ReleaseStatus, 'incoming'>;
  /** For incoming -> on-staging: the actual staging date (default: the planned date). */
  stagingDeployedOn?: string;
  confirmPrevious?: boolean;
}

export type AddResult = { cancelled: true } | { cancelled: false; release: ReleaseView; released: string[] };

export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseError';
  }
}

export const NOTE_EXTENSIONS = ['pdf', 'docx', 'md', 'txt'] as const;
const DIR = 'release-notes';
const INCOMING = '_incoming';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Allowed status changes (incoming only moves to staging; nothing goes back to incoming). */
const NEXT: Record<ReleaseStatus, ReleaseStatus[]> = {
  incoming: ['on-staging'],
  'on-staging': ['released', 'rolled-back'],
  released: ['on-staging', 'rolled-back'],
  'rolled-back': ['on-staging'],
};

const clean = (s: string | undefined): string | undefined => {
  const t = s?.normalize('NFC').replace(/\s+/g, ' ').trim();
  return t ? t : undefined;
};

/** Label as a folder-name segment: [A-Za-z0-9._-], accents stripped, at most 60 characters. */
export function labelSegment(label: string): string {
  const seg = label
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60)
    .replace(/[-.]+$/, '');
  return seg || 'release';
}

function validDate(d: string): boolean {
  return DATE_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
}

export function locationOf(r: Pick<Release, 'status' | 'folder'>): string {
  return r.status === 'incoming' ? `${DIR}/${INCOMING}/${r.folder}` : `${DIR}/${r.folder}`;
}

export class ReleaseNotes {
  private readonly maxBytes: number;
  private readonly fs: Pick<typeof nodeFs, 'realpath' | 'stat' | 'open'>;

  constructor(
    private readonly store: () => FileStore,
    private readonly pickFile: (o: { title: string; extensions: readonly string[] }) => Promise<string | null>,
    private readonly queue: ProjectQueue,
    private readonly onChanged: (slug: string) => void = () => undefined,
    o: { maxBytes?: number; fs?: Pick<typeof nodeFs, 'realpath' | 'stat' | 'open'> } = {},
  ) {
    this.maxBytes = o.maxBytes ?? 50 * 1024 * 1024;
    this.fs = o.fs ?? nodeFs;
  }

  /** Releases, newest staging date first; a damaged manifest is reported, not hidden. */
  async list(slug: string): Promise<{ releases: ReleaseView[]; error: string | null }> {
    const store = this.store();
    await this.assertProject(store, slug);
    let releases: Release[];
    try {
      releases = await this.readManifest(store, slug);
    } catch (e) {
      return { releases: [], error: (e as Error).message };
    }
    const views = await Promise.all(releases.map((r) => this.view(store, slug, r)));
    return { releases: views.sort((a, b) => b.stagingDeployedOn.localeCompare(a.stagingDeployedOn) || b.folder.localeCompare(a.folder)), error: null };
  }

  async pickAndAdd(req: AddRequest): Promise<AddResult> {
    const label = clean(req.label);
    if (!label) throw new ReleaseError('Enter a release label.');
    const buildLabel = clean(req.buildLabel);
    const jiraFixVersion = clean(req.jiraFixVersion);
    for (const [k, v] of Object.entries({ label, 'build label': buildLabel, 'Jira fix version': jiraFixVersion })) {
      if (v !== undefined && v.length > 200) throw new ReleaseError(`The ${k} is longer than 200 characters.`);
    }
    if (!validDate(req.stagingDeployedOn)) throw new ReleaseError('The staging date must be a valid YYYY-MM-DD date.');
    if (!['incoming', 'on-staging', 'released'].includes(req.status)) throw new ReleaseError('A new release is incoming, on staging or released.');
    if (!['delta', 'cumulative'].includes(req.noteType)) throw new ReleaseError('The note type is delta or cumulative.');

    const store = this.store();
    await this.assertProject(store, req.slug);
    // Everything that can be checked is checked before the dialog opens.
    this.checkAdd(await this.readManifest(store, req.slug), req);

    const picked = await this.pickFile({ title: 'Choose the release notes', extensions: NOTE_EXTENSIONS });
    if (!picked) return { cancelled: true };
    const ext = path.extname(picked).slice(1).toLowerCase();
    if (!(NOTE_EXTENSIONS as readonly string[]).includes(ext)) throw new ReleaseError(`Release notes must be ${NOTE_EXTENSIONS.map((e) => `.${e}`).join(', ')}.`);
    let bytes: Buffer;
    try {
      bytes = await readPickedFile(this.fs, picked, this.maxBytes);
      checkContent(ext, bytes);
    } catch (e) {
      if (e instanceof IntakeError) throw new ReleaseError(e.message);
      throw e;
    }
    const name = safeFileName(path.basename(picked), ext);

    return this.queue.run(req.slug, async () => {
      const s = this.store();
      const releases = await this.readManifest(s, req.slug);
      const previous = this.checkAdd(releases, req); // again: the manifest may have changed meanwhile
      const folder = await this.freeFolder(s, req.slug, releases, `${req.stagingDeployedOn}_${labelSegment(label)}`);
      const id = freeId(releases, folder);
      const release: Release = {
        id,
        folder,
        label,
        stagingDeployedOn: req.stagingDeployedOn,
        ...(buildLabel ? { buildLabel } : {}),
        status: req.status,
        noteType: req.noteType,
        ...(req.parent ? { parent: req.parent } : {}),
        ...(jiraFixVersion ? { jiraFixVersion } : {}),
        review: 'pending',
      };
      const loc = s.projectPath(req.slug, ...locationOf(release).split('/'));
      const next = [...releases.map((r) => (previous.includes(r.id) ? { ...r, status: 'released' as const } : r)), release];
      await s.writeAtomic(`${loc}/raw/${name}`, bytes);
      try {
        await this.writeManifest(s, req.slug, next);
      } catch (e) {
        await s.removeDir(loc).catch(() => undefined);
        throw e;
      }
      this.onChanged(req.slug);
      return { cancelled: false as const, release: await this.view(s, req.slug, release), released: previous };
    });
  }

  /** Moves a release to another status (AC4: one on staging; AC3: incoming folder moves up). */
  async setStatus(req: StatusRequest): Promise<{ release: ReleaseView; released: string[] }> {
    if (req.stagingDeployedOn !== undefined && !validDate(req.stagingDeployedOn)) throw new ReleaseError('The staging date must be a valid YYYY-MM-DD date.');
    return this.queue.run(req.slug, async () => {
      const s = this.store();
      await this.assertProject(s, req.slug);
      const releases = await this.readManifest(s, req.slug);
      const target = releases.find((r) => r.id === req.id);
      if (!target) throw new ReleaseError(`No release "${req.id}".`);
      if (target.status === req.status) return { release: await this.view(s, req.slug, target), released: [] };
      if (!NEXT[target.status].includes(req.status)) throw new ReleaseError(`A release that is ${target.status} cannot become ${req.status}.`);
      if (req.stagingDeployedOn !== undefined && target.status !== 'incoming') throw new ReleaseError('The staging date is set only when an incoming release goes on staging.');
      const previous = req.status === 'on-staging' ? this.onStagingOthers(releases, target.id, req.confirmPrevious) : [];

      let updated: Release = { ...target, status: req.status };
      let move: [string, string] | null = null;
      if (target.status === 'incoming') {
        const date = req.stagingDeployedOn ?? target.stagingDeployedOn;
        // Same name if it is free at the top level; the incoming folder itself is the one being moved.
        const others = releases.filter((r) => r.id !== target.id);
        const folder = await this.freeFolder(s, req.slug, others, `${date}_${target.folder.slice(11)}`, target.folder);
        updated = { ...updated, folder, stagingDeployedOn: date };
        move = [s.projectPath(req.slug, ...locationOf(target).split('/')), s.projectPath(req.slug, ...locationOf(updated).split('/'))];
      }
      const next = releases.map((r) => (r.id === target.id ? updated : previous.includes(r.id) ? { ...r, status: 'released' as const } : r));
      if (move && (await s.exists(move[0]))) await s.renameDir(move[0], move[1]);
      else if (move) await s.ensureDir(move[1]); // the incoming folder was removed by hand: start an empty one
      try {
        await this.writeManifest(s, req.slug, next);
      } catch (e) {
        if (move) await s.renameDir(move[1], move[0]).catch(() => undefined);
        throw e;
      }
      this.onChanged(req.slug);
      return { release: await this.view(s, req.slug, updated), released: previous };
    });
  }

  /** Checks a new release against the manifest; returns the on-staging release(s) it will move to released. */
  private checkAdd(releases: Release[], req: AddRequest): string[] {
    if (req.parent !== undefined) {
      const parent = releases.find((r) => r.id === req.parent);
      if (!parent) throw new ReleaseError(`The parent release "${req.parent}" does not exist.`);
      if (parent.status === 'incoming') throw new ReleaseError(`The parent release "${parent.label}" is still incoming; a hotfix needs a release that reached staging.`);
    }
    return req.status === 'on-staging' ? this.onStagingOthers(releases, null, req.confirmPrevious) : [];
  }

  private onStagingOthers(releases: Release[], self: string | null, confirmed: boolean | undefined): string[] {
    const others = releases.filter((r) => r.status === 'on-staging' && r.id !== self);
    if (others.length && !confirmed) {
      throw new ReleaseError(`${others.map((r) => `"${r.label}"`).join(', ')} is on staging now. Confirm to mark it released.`);
    }
    return others.map((r) => r.id);
  }

  /** A folder name not used in the manifest nor on disk (top level or _incoming; `moving` is the incoming folder being moved). */
  private async freeFolder(s: FileStore, slug: string, releases: Release[], base: string, moving?: string): Promise<string> {
    const taken = new Set(releases.map((r) => r.folder.toLowerCase()));
    for (let i = 1; i <= 200; i++) {
      const folder = i === 1 ? base : `${base.slice(0, 66)}-${i}`; // the label part stays <= 60 (schema)
      if (taken.has(folder.toLowerCase())) continue;
      if (await s.exists(s.projectPath(slug, DIR, folder))) continue;
      if (folder !== moving && (await s.exists(s.projectPath(slug, DIR, INCOMING, folder)))) continue;
      return folder;
    }
    throw new ReleaseError('Too many releases with this date and label.');
  }

  private async view(s: FileStore, slug: string, r: Release): Promise<ReleaseView> {
    const location = locationOf(r);
    const files = await s.listFiles(s.projectPath(slug, ...location.split('/'), 'raw')).catch(() => []);
    return { ...r, location, files };
  }

  private async assertProject(store: FileStore, slug: string): Promise<void> {
    await store.readData('app', store.projectPath(slug, 'app.yaml')).catch(() => {
      throw new ReleaseError(`No project "${slug}".`);
    });
  }

  private async readManifest(store: FileStore, slug: string): Promise<Release[]> {
    const rel = store.projectPath(slug, DIR, 'manifest.yaml');
    try {
      return (await store.readData('releaseManifest', rel)).releases;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ReleaseError(`${rel} cannot be used (${(e as Error).message}). Fix or restore it first; nothing was changed.`);
    }
  }

  private async writeManifest(store: FileStore, slug: string, releases: Release[]): Promise<void> {
    try {
      await store.writeData('releaseManifest', store.projectPath(slug, DIR, 'manifest.yaml'), { schemaVersion: 1, releases });
    } catch (e) {
      if (e instanceof DataFileError) throw new ReleaseError(`The release could not be recorded: ${e.message}`);
      throw e;
    }
  }
}

/** Id from the folder name (safeId has no "."), unique in the manifest. */
function freeId(releases: Release[], folder: string): string {
  const base = folder.replace(/\./g, '-').slice(0, 64).replace(/-+$/, '');
  const taken = new Set(releases.map((r) => r.id.toLowerCase()));
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base.slice(0, 60)}-${i}`;
    if (!taken.has(id.toLowerCase())) return id;
  }
}
