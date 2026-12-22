// Document intake and manifests (C-12c + F1-02; design §2 flow 1, FRS FR-02 US-DI-01): the main process
// shows the system file dialog, copies the picked file into the project and records it in the
// document type's manifest.yaml. The renderer never sends a path.
// - Only accepted formats per document type; the picked path must be a regular file (after symlinks)
//   no larger than maxBytes, read once with that cap (a file growing after the check cannot slip past).
//   The content must match the format: a PDF starts with %PDF-, .docx/.xlsx are zip packages
//   (password-protected Office files are refused with a readable message), text files hold no NUL.
// - Each upload gets its own folder <type dir>/<entry id>/raw/<file>; the id is built from the type,
//   module and version ("prd-checkout-v2-3"), so the folder still says which module/version it is.
// - The same file (same SHA-256) is never recorded twice in one manifest: "Already uploaded as <id>".
// - "current" is per module (FR-02 AC3/AC5): making a document current marks the other current
//   documents of the same module superseded. The renderer asks first (it knows the manifest).
// - Writes of one project run on the shared per-project queue. The file is written first, then the
//   manifest; if the manifest write fails the new folder is removed, so the manifest never names a
//   missing file and no unlisted file is left behind. A damaged manifest is never overwritten.
import { createHash, randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import { DataFileError, type FileStore } from '../fileStore';
import type { ProjectQueue } from '../approvals/projectQueue';
import type { DataOf } from '../schemas';

export const DOC_TYPES = {
  prd: { dir: 'docs/prd', label: 'PRD', extensions: ['pdf', 'docx', 'md', 'txt'] },
  frs: { dir: 'docs/frs', label: 'FRS', extensions: ['pdf', 'docx', 'md', 'txt'] },
  'test-case-sheet': { dir: 'sheets/test-cases', label: 'test-case sheet', extensions: ['xlsx', 'csv'] },
  'bug-sheet': { dir: 'sheets/bugs', label: 'bug sheet', extensions: ['xlsx', 'csv'] },
} as const;
export type DocType = keyof typeof DOC_TYPES;
export const DOC_TYPE_NAMES = Object.keys(DOC_TYPES) as DocType[];

export type ManifestEntry = DataOf<'docManifest'>['entries'][number];

export interface UploadRequest {
  slug: string;
  docType: DocType;
  /** Defaults to the file name without its extension. */
  title?: string;
  module?: string;
  version?: string;
  /** Document date, YYYY-MM-DD; defaults to today. */
  date?: string;
  /** Make this the current document of its module (the others of that module become superseded). */
  makeCurrent: boolean;
}
export type UploadResult = { cancelled: true } | { cancelled: false; entry: ManifestEntry; superseded: string[] };

export class IntakeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntakeError';
  }
}

export interface DocumentIntakeOptions {
  /** Largest accepted file (default 50 MB). */
  maxBytes?: number;
  fs?: Pick<typeof nodeFs, 'realpath' | 'stat' | 'open'>;
  now?: () => Date;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const text = (s: string | undefined): string | undefined => {
  const t = s?.normalize('NFC').trim();
  return t ? t : undefined;
};
const moduleKey = (m: string | undefined): string => (m ?? '').toLowerCase();

export class DocumentIntake {
  private readonly maxBytes: number;
  private readonly fs: Pick<typeof nodeFs, 'realpath' | 'stat' | 'open'>;
  private readonly now: () => Date;

  constructor(
    private readonly store: () => FileStore,
    /** System file dialog: resolves to the picked absolute path, or null when cancelled. */
    private readonly pickFile: (o: { title: string; extensions: readonly string[] }) => Promise<string | null>,
    private readonly queue: ProjectQueue,
    /** Called after a project's files changed (index.sync(project)). */
    private readonly onChanged: (slug: string) => void = () => undefined,
    o: DocumentIntakeOptions = {},
  ) {
    this.maxBytes = o.maxBytes ?? 50 * 1024 * 1024;
    this.fs = o.fs ?? nodeFs;
    this.now = o.now ?? (() => new Date());
  }

  /** Every manifest of a project; a missing manifest is empty, a damaged one is reported. */
  async list(slug: string): Promise<Record<DocType, { entries: ManifestEntry[]; error: string | null }>> {
    const store = this.store();
    await this.assertProject(store, slug);
    const out = {} as Record<DocType, { entries: ManifestEntry[]; error: string | null }>;
    for (const t of DOC_TYPE_NAMES) {
      try {
        out[t] = { entries: await this.readManifest(store, slug, t), error: null };
      } catch (e) {
        out[t] = { entries: [], error: e instanceof IntakeError ? e.message : (e as Error).message };
      }
    }
    return out;
  }

  async pickAndUpload(req: UploadRequest): Promise<UploadResult> {
    const type = DOC_TYPES[req.docType];
    if (!type) throw new IntakeError('Unknown document type.');
    const meta = { title: text(req.title), module: text(req.module), version: text(req.version), date: req.date ?? this.today() };
    for (const [k, v] of Object.entries({ title: meta.title, module: meta.module, version: meta.version })) {
      if (v !== undefined && v.length > 200) throw new IntakeError(`The ${k} is longer than 200 characters.`);
    }
    if (!DATE_RE.test(meta.date) || Number.isNaN(Date.parse(`${meta.date}T00:00:00Z`))) throw new IntakeError('The date must be YYYY-MM-DD.');
    const store = this.store();
    const identity = await this.assertProject(store, req.slug);
    await this.readManifest(store, req.slug, req.docType); // a damaged manifest stops us before the dialog

    const picked = await this.pickFile({ title: `Choose ${/^[AEFHILMNORSX]/.test(type.label) ? 'an' : 'a'} ${type.label} to upload`, extensions: type.extensions });
    if (!picked) return { cancelled: true };

    const ext = path.extname(picked).slice(1).toLowerCase();
    if (!(type.extensions as readonly string[]).includes(ext)) throw new IntakeError(`A ${type.label} must be ${type.extensions.map((e) => `.${e}`).join(', ')}.`);
    const bytes = await this.readCapped(picked);
    checkContent(ext, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const name = safeFileName(path.basename(picked), ext);

    return this.queue.run(req.slug, async () => {
      const s = this.store();
      const manifestPath = s.projectPath(req.slug, ...type.dir.split('/'), 'manifest.yaml');
      const entries = await this.readManifest(s, req.slug, req.docType);
      const dup = entries.find((e) => e.hash === hash);
      if (dup) throw new IntakeError(`Already uploaded as ${dup.id} ("${dup.title}").`);

      const id = await this.freeId(s, req.slug, req.docType, entries, meta.module, meta.version);
      const folder = s.projectPath(req.slug, ...type.dir.split('/'), id);
      const fileRel = `${type.dir}/${id}/raw/${name}`; // relative to the project (manifest `files`)
      const superseded = req.makeCurrent ? entries.filter((e) => e.status === 'current' && moduleKey(e.module) === moduleKey(meta.module)).map((e) => e.id) : [];
      const entry: ManifestEntry = {
        id,
        title: meta.title ?? name.slice(0, name.length - ext.length - 1),
        ...(meta.module ? { module: meta.module } : {}),
        ...(meta.version ? { version: meta.version } : {}),
        date: meta.date,
        status: req.makeCurrent ? 'current' : 'superseded',
        ...(superseded[0] ? { supersedes: superseded[0] } : {}),
        files: [fileRel],
        hash,
        uploadedBy: identity,
        uploadedAt: this.now().toISOString(),
      };
      const next = [...entries.map((e) => (superseded.includes(e.id) ? { ...e, status: 'superseded' as const } : e)), entry];

      await s.writeAtomic(`${folder}/raw/${name}`, bytes);
      try {
        await s.writeData('docManifest', manifestPath, { schemaVersion: 1, docType: req.docType, entries: next });
      } catch (e) {
        await s.removeDir(folder).catch(() => undefined);
        if (e instanceof DataFileError) throw new IntakeError(`The document could not be recorded: ${e.message}`);
        throw e;
      }
      this.onChanged(req.slug);
      return { cancelled: false as const, entry, superseded };
    });
  }

  /** Makes a recorded document the current one of its module (FR-02 AC3, AC4 "explicitly selects another"). */
  async setCurrent(slug: string, docType: DocType, id: string): Promise<{ superseded: string[] }> {
    const type = DOC_TYPES[docType];
    if (!type) throw new IntakeError('Unknown document type.');
    return this.queue.run(slug, async () => {
      const s = this.store();
      await this.assertProject(s, slug);
      const entries = await this.readManifest(s, slug, docType);
      const target = entries.find((e) => e.id === id);
      if (!target) throw new IntakeError(`No ${type.label} "${id}".`);
      const superseded = entries.filter((e) => e.id !== id && e.status === 'current' && moduleKey(e.module) === moduleKey(target.module)).map((e) => e.id);
      if (target.status === 'current' && superseded.length === 0) return { superseded };
      const next = entries.map((e) => (e.id === id ? { ...e, status: 'current' as const } : superseded.includes(e.id) ? { ...e, status: 'superseded' as const } : e));
      await s.writeData('docManifest', s.projectPath(slug, ...type.dir.split('/'), 'manifest.yaml'), { schemaVersion: 1, docType, entries: next });
      this.onChanged(slug);
      return { superseded };
    });
  }

  private today(): string {
    const d = this.now();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** The project must exist; returns who is uploading ("Name (CODE)"). */
  private async assertProject(store: FileStore, slug: string): Promise<string> {
    const appFile = store.projectPath(slug, 'app.yaml'); // validates the slug
    await store.readData('app', appFile).catch(() => {
      throw new IntakeError(`No project "${slug}".`);
    });
    const wb = await store.readData('workbench', 'workbench.yaml');
    return `${wb.qaIdentity.name} (${wb.qaIdentity.code})`;
  }

  private async readManifest(store: FileStore, slug: string, docType: DocType): Promise<ManifestEntry[]> {
    const rel = store.projectPath(slug, ...DOC_TYPES[docType].dir.split('/'), 'manifest.yaml');
    try {
      const m = await store.readData('docManifest', rel);
      if (m.docType !== docType) throw new IntakeError(`${rel} is for "${m.docType}", not "${docType}". Fix the file first.`);
      return m.entries;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      if (e instanceof IntakeError) throw e;
      throw new IntakeError(`${rel} cannot be used (${(e as Error).message}). Fix or restore it first; nothing was changed.`);
    }
  }

  /** Entry id from type, module and version, unique in the manifest and on disk. */
  private async freeId(store: FileStore, slug: string, docType: DocType, entries: ManifestEntry[], module?: string, version?: string): Promise<string> {
    const base = entryIdBase(docType, module, version);
    const taken = new Set(entries.map((e) => e.id.toLowerCase()));
    for (let i = 1; i <= 200; i++) {
      const id = i === 1 ? base : `${base.slice(0, 60)}-${i}`;
      if (taken.has(id.toLowerCase())) continue;
      if (await store.exists(store.projectPath(slug, ...DOC_TYPES[docType].dir.split('/'), id))) continue;
      return id;
    }
    return `${base.slice(0, 50)}-${randomBytes(4).toString('hex')}`;
  }

  private readCapped(picked: string): Promise<Buffer> {
    return readPickedFile(this.fs, picked, this.maxBytes);
  }
}

/**
 * Reads a file picked in the system dialog: a regular file (after symlinks), not empty, at most maxBytes,
 * read once with that cap (a file that grew after the size check is refused, not truncated).
 */
export async function readPickedFile(fs: Pick<typeof nodeFs, 'realpath' | 'stat' | 'open'>, picked: string, maxBytes: number): Promise<Buffer> {
  let real: string;
  try {
    real = await fs.realpath(picked);
  } catch {
    throw new IntakeError('The chosen file cannot be read.');
  }
  const st = await fs.stat(real);
  if (!st.isFile()) throw new IntakeError('Choose a file, not a folder or device.');
  const tooBig = () => new IntakeError(`The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  if (st.size > maxBytes) throw tooBig();
  const fh = await fs.open(real, 'r');
  try {
    const buf = Buffer.alloc(maxBytes + 1);
    let len = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, len, buf.length - len, null);
      if (bytesRead === 0) break;
      len += bytesRead;
      if (len > maxBytes) throw tooBig();
    }
    if (len === 0) throw new IntakeError('The file is empty.');
    return buf.subarray(0, len);
  } finally {
    await fh.close();
  }
}

/** "prd-checkout-v2-3": type, module and version as a safe id (FRS §22 safeId). */
export function entryIdBase(docType: DocType, module?: string, version?: string): string {
  const part = (s: string | undefined) =>
    (s ?? '')
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const ver = part(version);
  const pieces = [docType, part(module), ver && (/^\d/.test(ver) ? `v${ver}` : ver)].filter(Boolean);
  return pieces.join('-').slice(0, 64).replace(/-+$/, '');
}

const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** The bytes must be what the extension says (FR-02 edge case: corrupt or password-protected files). */
export function checkContent(ext: string, bytes: Buffer): void {
  if (ext === 'pdf') {
    if (!bytes.subarray(0, 1024).includes('%PDF-')) throw new IntakeError('This is not a valid PDF (it may be damaged).');
    if (bytes.includes('/Encrypt')) throw new IntakeError('This PDF is password-protected or encrypted. Save a copy without protection and upload that.');
    return;
  }
  if (ext === 'docx' || ext === 'xlsx') {
    const word = ext === 'docx' ? 'Word' : 'Excel';
    if (bytes.subarray(0, 8).equals(OLE_MAGIC)) throw new IntakeError(`This ${word} file is password-protected or in the old .${ext.slice(0, 3)} format. Save it as a normal .${ext} without a password and upload that.`);
    if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50 || !bytes.includes('[Content_Types].xml')) throw new IntakeError(`This is not a valid .${ext} file (it may be damaged).`);
    return;
  }
  // md, txt, csv: text, so no NUL bytes near the start.
  if (bytes.subarray(0, 8192).includes(0)) throw new IntakeError(`This does not look like a text file, although it is named .${ext}.`);
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** A file name that is safe on macOS and Windows and keeps the (already checked) extension. */
export function safeFileName(original: string, ext: string): string {
  const nfc = original.normalize('NFC');
  const base = nfc.slice(0, nfc.length - (ext.length + 1));
  let stem = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, 120);
  if (stem === '' || WINDOWS_RESERVED.test(stem)) stem = `_${stem || 'document'}`;
  return `${stem}.${ext}`;
}
