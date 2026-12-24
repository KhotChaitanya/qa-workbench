// FileStore (C-02, design §3.8, FRS §3.3): every data-file read and write goes through here.
// - Paths: relative to the data root, lexical containment (resolveInside) plus a realpath check so a
//   symlink inside the data folder cannot point outside it; symlinked targets are refused. No URL decoding.
// - Writes: validate first, then temp file in the same folder -> fsync -> rename (atomic), with
//   retries on EPERM/EBUSY/EACCES (Windows antivirus and indexer locks), temp file removed on failure.
// - Reads: size limit, YAML (aliases capped, duplicate keys refused) or JSON, then schema validation.
// - Newer schemaVersion (C-04): reported to the SchemaVersionGate, which makes every later write fail.
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { validateData, type DataInput, type DataKind, type DataOf, type SchemaError } from './schemas';
import { isValidSlug, resolveRelative } from '../security/policy';
import { NewerSchemaError, newerSchemaVersion, type SchemaVersionGate } from './schemaVersionGate';

export type Fs = Pick<typeof nodeFs, 'readFile' | 'open' | 'rename' | 'unlink' | 'mkdir' | 'realpath' | 'lstat' | 'stat' | 'readdir' | 'rm'>;

export class PathError extends Error {
  constructor(readonly relPath: string, reason: string) {
    super(`Refused path "${relPath}": ${reason}`);
    this.name = 'PathError';
  }
}

export class DataFileError extends Error {
  constructor(readonly relPath: string, readonly errors: SchemaError[]) {
    super(`${relPath}: ${errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    this.name = 'DataFileError';
  }
}

export interface FileStoreOptions {
  fs?: Fs;
  sleep?: (ms: number) => Promise<void>;
  /** Rename attempts before giving up (design §3.8: 5). */
  renameAttempts?: number;
  /** Largest data file read, in bytes. */
  maxReadBytes?: number;
  /** Data-folder stores share one gate; without it newer files still fail to read but writes are not blocked. */
  gate?: SchemaVersionGate;
}

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const isInside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export class FileStore {
  private readonly fs: Fs;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly attempts: number;
  private readonly maxRead: number;
  private readonly gate: SchemaVersionGate | undefined;
  private realRoot: string | null = null;

  constructor(readonly root: string, opts: FileStoreOptions = {}) {
    this.fs = opts.fs ?? nodeFs;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.attempts = opts.renameAttempts ?? 5;
    this.maxRead = opts.maxReadBytes ?? 5 * 1024 * 1024;
    this.gate = opts.gate;
  }

  /** Path of a file inside a project: apps/<slug>/<rest>. The slug is validated. */
  projectPath(slug: string, ...rest: string[]): string {
    if (!isValidSlug(slug)) throw new PathError(slug, 'invalid project slug');
    return ['apps', slug, ...rest].join('/');
  }

  /** Lexical containment: absolute path for a path relative to the data root. */
  resolve(relPath: string): string {
    // Absolute paths are refused, not reinterpreted: one reaching FileStore is a bug upstream.
    if (/^[\\/]/.test(relPath) || /^[A-Za-z]:/.test(relPath) || path.isAbsolute(relPath)) throw new PathError(relPath, 'absolute path');
    const abs = resolveRelative(this.root, relPath);
    if (!abs) throw new PathError(relPath, 'outside the data folder');
    return abs;
  }

  async readData<K extends DataKind>(kind: K, relPath: string): Promise<DataOf<K>> {
    const text = await this.readText(relPath);
    let data: unknown;
    try {
      data = relPath.endsWith('.json') ? JSON.parse(text) : parseYaml(text, { uniqueKeys: true, maxAliasCount: 100 });
    } catch (e) {
      throw new DataFileError(relPath, [{ path: '/', message: `not valid ${relPath.endsWith('.json') ? 'JSON' : 'YAML'}: ${(e as Error).message.split('\n')[0]}` }]);
    }
    const newer = newerSchemaVersion(data);
    if (newer !== null) {
      this.gate?.report(relPath, newer);
      throw new NewerSchemaError(relPath, newer, data);
    }
    const r = validateData(kind, data);
    if (!r.ok) throw new DataFileError(relPath, r.errors);
    return r.value;
  }

  async writeData<K extends DataKind>(kind: K, relPath: string, data: DataInput<K>): Promise<void> {
    const copy: unknown = structuredClone(data);
    const r = validateData(kind, copy);
    if (!r.ok) throw new DataFileError(relPath, r.errors);
    const text = relPath.endsWith('.json') ? JSON.stringify(r.value, null, 2) + '\n' : stringifyYaml(r.value, { lineWidth: 0 });
    await this.writeAtomic(relPath, text);
  }

  async readText(relPath: string): Promise<string> {
    const abs = await this.checkedExisting(relPath);
    const st = await this.fs.stat(abs);
    if (st.size > this.maxRead) throw new PathError(relPath, `file larger than ${this.maxRead} bytes`);
    return this.fs.readFile(abs, 'utf8');
  }

  /** Raw bytes of a file (an uploaded document or sheet), same checks as readText, own size limit. */
  async readBytes(relPath: string, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
    const abs = await this.checkedExisting(relPath);
    const st = await this.fs.stat(abs);
    if (!st.isFile()) throw new PathError(relPath, 'not a file');
    if (st.size > maxBytes) throw new PathError(relPath, `file larger than ${maxBytes} bytes`);
    return this.fs.readFile(abs);
  }

  /** Atomic write: same-folder temp file, fsync, rename with retries. */
  async writeAtomic(relPath: string, content: string | Uint8Array): Promise<void> {
    this.gate?.assertWritable(relPath);
    const abs = this.resolve(relPath);
    const dir = path.dirname(abs);
    // Check the deepest folder that already exists before creating any: through a symlinked folder,
    // mkdir would otherwise create the missing folders outside the data folder before the check.
    // (A missing data root is simply created below, as before: nothing above it is ours to check.)
    const existing = await this.existingAncestor(dir);
    if (isInside(path.resolve(this.root), existing)) await this.assertRealInside(existing, relPath);
    await this.fs.mkdir(dir, { recursive: true });
    await this.assertRealInside(dir, relPath);
    await this.refuseSymlink(abs, relPath);

    const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const fh = await this.fs.open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(content);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await this.renameWithRetry(tmp, abs);
    } catch (e) {
      await this.fs.unlink(tmp).catch(() => undefined);
      throw e;
    }
  }

  /** Creates a folder (and its parents) inside the data folder, with the same checks as a write. */
  async ensureDir(relPath: string): Promise<void> {
    this.gate?.assertWritable(relPath);
    const abs = this.resolve(relPath);
    const existing = await this.existingAncestor(abs);
    if (isInside(path.resolve(this.root), existing)) await this.assertRealInside(existing, relPath);
    await this.fs.mkdir(abs, { recursive: true });
    await this.assertRealInside(abs, relPath);
  }

  /** Names of the real sub-folders of a folder (symlinks are never listed); [] when it does not exist. */
  async listDirs(relPath: string): Promise<string[]> {
    const abs = this.resolve(relPath);
    try {
      await this.refuseSymlink(abs, relPath);
      await this.assertRealInside(abs, relPath);
      const ents = await this.fs.readdir(abs, { withFileTypes: true });
      return ents.filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name).sort();
    } catch (e) {
      if (code(e) === 'ENOENT') return [];
      throw e;
    }
  }

  /** Names of the regular files of a folder (symlinks are never listed); [] when it does not exist. */
  async listFiles(relPath: string): Promise<string[]> {
    const abs = this.resolve(relPath);
    try {
      await this.refuseSymlink(abs, relPath);
      await this.assertRealInside(abs, relPath);
      const ents = await this.fs.readdir(abs, { withFileTypes: true });
      return ents.filter((e) => e.isFile()).map((e) => e.name).sort();
    } catch (e) {
      if (code(e) === 'ENOENT') return [];
      throw e;
    }
  }

  /** True when something (file, folder or link) exists at the path. */
  async exists(relPath: string): Promise<boolean> {
    try {
      await this.fs.lstat(this.resolve(relPath));
      return true;
    } catch (e) {
      if (code(e) === 'ENOENT') return false;
      throw e;
    }
  }

  /** Moves a folder within the data folder; refuses when the target already exists. */
  async renameDir(fromRel: string, toRel: string): Promise<void> {
    this.gate?.assertWritable(toRel);
    const from = this.resolve(fromRel);
    const to = this.resolve(toRel);
    await this.refuseSymlink(from, fromRel);
    await this.assertRealInside(from, fromRel);
    await this.assertRealInside(path.dirname(to), toRel);
    if (await this.exists(toRel)) throw new PathError(toRel, 'already exists');
    await this.renameWithRetry(from, to);
  }

  /** Deletes one file (missing is fine). A link is refused, never followed. */
  async removeFile(relPath: string): Promise<void> {
    this.gate?.assertWritable(relPath);
    const abs = this.resolve(relPath);
    await this.refuseSymlink(abs, relPath);
    // A missing parent folder means there is nothing to delete; check the nearest folder that exists.
    await this.assertRealInside(await this.existingAncestor(path.dirname(abs)), relPath);
    const st = await this.fs.lstat(abs).catch(() => null);
    if (st?.isDirectory()) throw new PathError(relPath, 'is a folder');
    await this.fs.rm(abs, { force: true });
  }

  /** Deletes a folder and everything in it. Links inside are removed, never followed. */
  async removeDir(relPath: string): Promise<void> {
    this.gate?.assertWritable(relPath);
    const abs = this.resolve(relPath);
    if (abs === path.resolve(this.root)) throw new PathError(relPath, 'is the data folder');
    if (!(await this.exists(relPath))) return; // nothing to delete
    await this.refuseSymlink(abs, relPath);
    await this.assertRealInside(abs, relPath);
    await this.fs.rm(abs, { recursive: true, force: true });
  }

  private async renameWithRetry(from: string, to: string): Promise<void> {
    for (let i = 1; ; i++) {
      try {
        await this.fs.rename(from, to);
        return;
      } catch (e) {
        if (!RETRYABLE.has(code(e) ?? '') || i >= this.attempts) throw e;
        await this.sleep(50 * 2 ** (i - 1)); // 50, 100, 200, 400 ms
      }
    }
  }

  private async rootReal(): Promise<string> {
    this.realRoot ??= await this.fs.realpath(this.root);
    return this.realRoot;
  }

  private async assertRealInside(absDir: string, relPath: string): Promise<void> {
    const real = await this.fs.realpath(absDir);
    if (!isInside(await this.rootReal(), real)) throw new PathError(relPath, 'folder resolves outside the data folder (symlink)');
  }

  /** The folder itself or its nearest parent that exists (the data root always does). */
  private async existingAncestor(dir: string): Promise<string> {
    for (let d = dir; ; d = path.dirname(d)) {
      try {
        await this.fs.lstat(d);
        return d;
      } catch (e) {
        if (code(e) !== 'ENOENT' || path.dirname(d) === d) throw e;
      }
    }
  }

  private async refuseSymlink(abs: string, relPath: string): Promise<void> {
    try {
      if ((await this.fs.lstat(abs)).isSymbolicLink()) throw new PathError(relPath, 'is a symlink');
    } catch (e) {
      if (e instanceof PathError) throw e;
      if (code(e) !== 'ENOENT') throw e;
    }
  }

  private async checkedExisting(relPath: string): Promise<string> {
    const abs = this.resolve(relPath);
    await this.refuseSymlink(abs, relPath);
    await this.assertRealInside(path.dirname(abs), relPath);
    return abs;
  }
}
