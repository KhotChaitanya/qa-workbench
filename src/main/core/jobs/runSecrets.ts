// Run secrets files (C-06d, design §2 flow 6 steps 4 and 9, §4 row 28).
// A run's test credentials go to userData/run-secrets/<runId>.json (owner-only; Windows relies on the
// user-profile ACL), the test process gets the path in QAWB_SECRETS_FILE, and the file is deleted in
// `finally`. A crash can skip `finally`, so startup deletes everything left in the folder: the
// single-instance lock guarantees that no run of this app is in progress at that moment.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { FileStore } from '../fileStore';

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/; // same as the run record's runId (safeId)

export class RunSecrets {
  private readonly store: FileStore;

  constructor(readonly dir: string) {
    this.store = new FileStore(dir);
  }

  /** Path of a run's secrets file. */
  pathFor(runId: string): string {
    if (!RUN_ID_RE.test(runId)) throw new Error('invalid run id');
    return path.join(this.dir, `${runId}.json`);
  }

  /** Write the file (0600, folder 0700, atomic) and return its path. */
  async write(runId: string, secrets: unknown): Promise<string> {
    const file = this.pathFor(runId);
    await this.ensureDir();
    await this.store.writeAtomic(`${runId}.json`, JSON.stringify(secrets));
    return file;
  }

  async remove(runId: string): Promise<void> {
    await fs.rm(this.pathFor(runId), { force: true });
  }

  /** The secrets file exists only while `fn` runs, whatever happens inside it. */
  async with<T>(runId: string, secrets: unknown, fn: (file: string) => Promise<T>): Promise<T> {
    const file = await this.write(runId, secrets);
    try {
      return await fn(file);
    } finally {
      await this.remove(runId);
    }
  }

  /** Startup: delete every leftover entry. Returns the number removed. Never follows symlinks. */
  async sweep(): Promise<number> {
    let st;
    try {
      st = await fs.lstat(this.dir);
    } catch {
      return 0; // no folder, nothing left behind
    }
    if (!st.isDirectory()) {
      // a file or symlink where the folder should be: remove the link itself, never its target
      await fs.rm(this.dir, { force: true });
      return 1;
    }
    const names = await fs.readdir(this.dir);
    for (const n of names) await fs.rm(path.join(this.dir, n), { recursive: true, force: true });
    await fs.chmod(this.dir, 0o700).catch(() => undefined);
    return names.length;
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const st = await fs.lstat(this.dir);
    if (!st.isDirectory()) throw new Error('run-secrets is not a folder');
    await fs.chmod(this.dir, 0o700).catch(() => undefined);
  }
}
