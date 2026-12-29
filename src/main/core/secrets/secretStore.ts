// SecretStore (C-07, design §3.8 and §4 row 12, FRS FR-14 AC4): encrypted secrets in userData/secrets/.
// - Encryption is Electron safeStorage (async API): Keychain on macOS, DPAPI on Windows. The crypto
//   layer is injected so the store is testable; main passes the safeStorage adapter.
// - A value that can no longer be decrypted (e.g. Keychain access lost after an unsigned update) is
//   reported as `unreadable` so the UI asks for it again; it never throws into the caller's flow.
// - Values only leave the main process through the code that needs them (JiraAdapter, the run's
//   secrets file); there is no IPC that returns a value. Callers mask what they decrypt (ctx.mask).
// - Files are named by a hash of the reference, so a reference can never form a path.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { FileStore } from '../fileStore';

export interface SecretCrypto {
  /** False when the OS store is missing or would fall back to plain text (Linux basic_text). */
  isAvailable(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  /** Throws when the blob cannot be decrypted. */
  decrypt(blob: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }>;
}

/** Same shape as accounts.yaml `secretRef`; the Jira token uses `jira:<host>`. */
export const SECRET_REF_RE = /^[a-z0-9][a-z0-9:._-]{0,79}$/;

export type SecretRead = { state: 'ok'; value: string } | { state: 'missing' } | { state: 'unreadable'; reason: string };
export type SecretStatus = 'ok' | 'missing' | 'unreadable';

interface SecretFile {
  v: 1;
  ref: string;
  blob: string; // base64
  updatedAt: string;
}

export class SecretUnavailableError extends Error {
  constructor() {
    super('Secure storage is not available on this computer, so secrets cannot be saved.');
    this.name = 'SecretUnavailableError';
  }
}

export class SecretStore {
  private readonly store: FileStore;

  constructor(readonly dir: string, private readonly crypto: SecretCrypto) {
    this.store = new FileStore(dir);
  }

  isAvailable(): Promise<boolean> {
    return this.crypto.isAvailable().catch(() => false);
  }

  async set(ref: string, value: string): Promise<void> {
    const name = fileName(ref);
    if (value.length === 0 || value.length > 10_000) throw new Error('A secret must be 1 to 10000 characters.');
    if (!(await this.isAvailable())) throw new SecretUnavailableError();
    const blob = await this.crypto.encrypt(value);
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dir, 0o700).catch(() => undefined);
    const file: SecretFile = { v: 1, ref, blob: blob.toString('base64'), updatedAt: new Date().toISOString() };
    await this.store.writeAtomic(name, JSON.stringify(file));
  }

  async get(ref: string): Promise<SecretRead> {
    const name = fileName(ref);
    let file: SecretFile;
    try {
      file = JSON.parse(await this.store.readText(name)) as SecretFile;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
      return { state: 'unreadable', reason: 'the stored secret file is damaged' };
    }
    if (file?.v !== 1 || file.ref !== ref || typeof file.blob !== 'string') return { state: 'unreadable', reason: 'the stored secret file is damaged' };
    let out: { value: string; shouldReEncrypt: boolean };
    try {
      out = await this.crypto.decrypt(Buffer.from(file.blob, 'base64'));
    } catch {
      return { state: 'unreadable', reason: 'it can no longer be decrypted on this computer (for example after an app update); enter it again' };
    }
    if (out.shouldReEncrypt) await this.set(ref, out.value).catch(() => undefined); // key rotated: keep it readable
    return { state: 'ok', value: out.value };
  }

  /** For the UI: whether a value is stored and readable. Never returns the value. */
  async status(ref: string): Promise<SecretStatus> {
    return (await this.get(ref)).state;
  }

  async delete(ref: string): Promise<void> {
    await fs.rm(path.join(this.dir, fileName(ref)), { force: true });
  }

  /**
   * References of the stored secrets that start with `prefix` (file names are hashes, so the reference
   * inside each file is read; nothing is decrypted). Damaged files are skipped.
   */
  async refs(prefix: string): Promise<string[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const out: string[] = [];
    for (const name of names.filter((n) => /^[a-f0-9]{40}\.json$/.test(n)).sort()) {
      try {
        const ref = (JSON.parse(await this.store.readText(name)) as Partial<SecretFile>).ref;
        if (typeof ref === 'string' && ref.startsWith(prefix) && SECRET_REF_RE.test(ref) && fileName(ref) === name) out.push(ref);
      } catch {
        /* damaged or vanished: not listed */
      }
    }
    return out;
  }
}

function fileName(ref: string): string {
  if (!SECRET_REF_RE.test(ref)) throw new Error('invalid secret reference');
  return `${createHash('sha256').update(ref).digest('hex').slice(0, 40)}.json`;
}
