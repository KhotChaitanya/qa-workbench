// Per-file read-only for source/ (F1-05c, FRS FR-04 AC3, design §2 flow 9 step 5, failure modes 5 and 19).
// - Only regular files change; folders stay writable (git must create and remove files in them during a
//   pull), and `.git` folders are skipped (git writes its index and refs there).
// - Links are never followed or changed: chmod on a link would change the file it points to, which may
//   be outside source/.
// - Node's chmod sets the read-only attribute on Windows (the per-file equivalent of `attrib +R`), so the
//   same code runs on both platforms. [Windows behaviour to be confirmed by the deferred Windows run.]
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';

const BATCH = 64;

async function* regularFiles(root: string, rel = ''): AsyncGenerator<{ abs: string; rel: string; mode: number }> {
  const dir = path.join(root, rel);
  const entries = await nodeFs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === '.git') continue;
      yield* regularFiles(root, r);
    } else if (e.isFile()) {
      const abs = path.join(dir, e.name);
      const st = await nodeFs.lstat(abs);
      if (st.isFile()) yield { abs, rel: r, mode: st.mode & 0o7777 };
    }
  }
}

/** Removes (readOnly) or restores (owner) write permission on every regular file under root. Returns how many files changed. */
export async function setTreeReadOnly(root: string, readOnly: boolean): Promise<number> {
  let changed = 0;
  let batch: Promise<void>[] = [];
  for await (const f of regularFiles(root)) {
    const mode = readOnly ? f.mode & ~0o222 : f.mode | 0o200;
    if (mode === f.mode) continue;
    changed++;
    batch.push(nodeFs.chmod(f.abs, mode));
    if (batch.length >= BATCH) {
      await Promise.all(batch);
      batch = [];
    }
  }
  await Promise.all(batch);
  return changed;
}

/** Files under root that are writable by anyone (should be none after a pull). */
export async function writableFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for await (const f of regularFiles(root)) if (f.mode & 0o222) out.push(f.rel);
  return out.sort();
}

/** Deletes a tree that may hold read-only files (Windows refuses to delete those). */
export async function removeTree(abs: string): Promise<void> {
  await setTreeReadOnly(abs, false).catch(() => undefined);
  await nodeFs.rm(abs, { recursive: true, force: true });
}
