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

export type Fs = Pick<typeof nodeFs, 'readFile' | 'open' | 'rename' | 'unlink' | 'mkdir' | 'realpath' | 'lstat' | 'stat'>;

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
