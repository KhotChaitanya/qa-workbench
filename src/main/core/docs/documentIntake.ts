// Document intake (C-12c, design §2 flow 1, FRS FR-02 US-DI-01 AC1/AC2): the main process shows the
// system file dialog and copies the picked file into the project. The renderer never sends a path.
// - Only accepted formats per document type; the picked path must be a regular file (after symlinks)
//   no larger than maxBytes, read once with that cap (a file growing after the check cannot slip past).
// - The stored name is made safe for macOS and Windows (no separators, control or reserved characters,
//   no reserved device names, no leading dots, bounded length); an existing name gets " (2)", " (3)"...
// - The target folder is apps/<slug>/<type dir>/<folder>/raw/ and goes through FileStore, which
//   checks containment (also through symlinks), refuses writes in read-only mode and writes atomically.
// - The manifest entry (id, version, status, supersedes) is F1-02; this returns the stored file.
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import type { FileStore } from '../fileStore';

export const DOC_TYPES = {
  prd: { dir: 'docs/prd', label: 'PRD', extensions: ['pdf', 'docx', 'md', 'txt'] },
  frs: { dir: 'docs/frs', label: 'FRS', extensions: ['pdf', 'docx', 'md', 'txt'] },
  'test-case-sheet': { dir: 'sheets/test-cases', label: 'test-case sheet', extensions: ['xlsx', 'csv'] },
  'bug-sheet': { dir: 'sheets/bugs', label: 'bug sheet', extensions: ['xlsx', 'csv'] },
} as const;
export type DocType = keyof typeof DOC_TYPES;

/** Module or version folder name, e.g. "login" or "v2.3". */
export const FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isValidFolder = (s: string): boolean => FOLDER_RE.test(s) && !s.includes('..');

export interface PickRequest {
  slug: string;
  docType: DocType;
  folder: string;
}
export interface StoredFile {
  /** Relative to the data root. */
  relPath: string;
  name: string;
  size: number;
  sha256: string;
}
export type PickResult = { cancelled: true } | { cancelled: false; file: StoredFile };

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
}

export class DocumentIntake {
  private readonly maxBytes: number;
  private readonly fs: Pick<typeof nodeFs, 'realpath' | 'stat' | 'open'>;

  constructor(
    private readonly store: () => FileStore,
    /** System file dialog: resolves to the picked absolute path, or null when cancelled. */
    private readonly pickFile: (o: { title: string; extensions: readonly string[] }) => Promise<string | null>,
    o: DocumentIntakeOptions = {},
  ) {
    this.maxBytes = o.maxBytes ?? 50 * 1024 * 1024;
    this.fs = o.fs ?? nodeFs;
  }

  async pickAndCopy(req: PickRequest): Promise<PickResult> {
    const type = DOC_TYPES[req.docType];
    if (!type) throw new IntakeError('Unknown document type.');
    if (!isValidFolder(req.folder)) throw new IntakeError('Module or version: letters, digits, ".", "_" or "-" (up to 64).');
    const store = this.store();
    const appFile = store.projectPath(req.slug, 'app.yaml'); // validates the slug
    await store.readData('app', appFile).catch(() => {
      throw new IntakeError(`No project "${req.slug}".`);
    });

    const picked = await this.pickFile({ title: `Choose a ${type.label} to upload`, extensions: type.extensions });
    if (!picked) return { cancelled: true };

    const ext = path.extname(picked).slice(1).toLowerCase();
    if (!(type.extensions as readonly string[]).includes(ext)) throw new IntakeError(`A ${type.label} must be ${type.extensions.map((e) => `.${e}`).join(', ')}.`);
    const bytes = await this.readCapped(picked);

    const dir = store.projectPath(req.slug, ...type.dir.split('/'), req.folder, 'raw');
    const name = await this.freeName(store, dir, safeFileName(path.basename(picked), ext));
    const relPath = `${dir}/${name}`;
    await store.writeAtomic(relPath, bytes);
    return { cancelled: false, file: { relPath, name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
  }

  private async readCapped(picked: string): Promise<Buffer> {
    let real: string;
    try {
      real = await this.fs.realpath(picked);
    } catch {
      throw new IntakeError('The chosen file cannot be read.');
    }
    const st = await this.fs.stat(real);
    if (!st.isFile()) throw new IntakeError('Choose a file, not a folder or device.');
    if (st.size > this.maxBytes) throw new IntakeError(`The file is larger than ${Math.round(this.maxBytes / 1024 / 1024)} MB.`);
    const fh = await this.fs.open(real, 'r');
    try {
      // Read at most maxBytes + 1: a file that grew after stat is refused rather than truncated.
      const buf = Buffer.alloc(this.maxBytes + 1);
      let len = 0;
      for (;;) {
        const { bytesRead } = await fh.read(buf, len, buf.length - len, null);
        if (bytesRead === 0) break;
        len += bytesRead;
        if (len > this.maxBytes) throw new IntakeError(`The file is larger than ${Math.round(this.maxBytes / 1024 / 1024)} MB.`);
      }
      if (len === 0) throw new IntakeError('The file is empty.');
      return buf.subarray(0, len);
    } finally {
      await fh.close();
    }
  }

  private async freeName(store: FileStore, dir: string, name: string): Promise<string> {
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let i = 1; i <= 100; i++) {
      const candidate = i === 1 ? name : `${stem} (${i})${ext}`;
      try {
        await this.fs.stat(store.resolve(`${dir}/${candidate}`));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return candidate;
        throw e;
      }
    }
    throw new IntakeError('Too many files with this name in the folder.');
  }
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
