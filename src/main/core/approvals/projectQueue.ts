// Per-project write queue (C-08a, design §3.4): approvals and editor saves of one project run one at
// a time, in order, so an edit and an approval can never interleave. Different projects run in
// parallel. The "is the file still what the user saw?" check runs INSIDE the queue, right before the
// write. A failing task never blocks the tasks queued after it.
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { DataFileError, FileStore } from '../fileStore';
import { classifyDataFile } from '../index/scanner';
import { validateData } from '../schemas';
import { isValidSlug } from '../../security/policy';

export const hashText = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export class ConflictError extends Error {
  constructor(readonly relPath: string, readonly expected: string | null, readonly actual: string | null) {
    super(`${relPath} was changed since it was opened. Reload it to see the current version.`);
    this.name = 'ConflictError';
  }
}

/** sha256 of a file's current text, or null when it does not exist. */
export async function currentHash(store: FileStore, relPath: string): Promise<string | null> {
  try {
    return hashText(await store.readText(relPath));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Throws ConflictError unless the file's hash is `expected` (null = the file must not exist yet). */
export async function assertUnchanged(store: FileStore, relPath: string, expected: string | null): Promise<void> {
  const actual = await currentHash(store, relPath);
  if (actual !== expected) throw new ConflictError(relPath, expected, actual);
}

export class ProjectQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly counts = new Map<string, number>();

  /** Run `fn` after every task queued earlier for this project has finished. */
  run<T>(project: string, fn: () => Promise<T>): Promise<T> {
    if (!isValidSlug(project)) return Promise.reject(new Error('invalid project slug'));
    const prev = this.tails.get(project) ?? Promise.resolve();
    this.counts.set(project, (this.counts.get(project) ?? 0) + 1);
    const task = prev.then(fn);
    const tail = task.then(
      () => undefined,
      () => undefined, // the next task runs even if this one failed
    );
    this.tails.set(project, tail);
    void tail.then(() => {
      const n = (this.counts.get(project) ?? 1) - 1;
      if (n === 0) {
        this.counts.delete(project);
        if (this.tails.get(project) === tail) this.tails.delete(project);
      } else this.counts.set(project, n);
    });
    return task;
  }

  /** Tasks queued or running for a project. */
  pending(project: string): number {
    return this.counts.get(project) ?? 0;
  }
}

/** Project folders the editor may write (confirmed by the user, 21 Dec 2026); app.yaml goes through project.save. */
export const EDITABLE = [/^test-cases\/[^/]+\.yaml$/, /^tests\/.+/, /^knowledge\/.+/];

export type SaveResult = { ok: true; hash: string } | { ok: false; conflict: true; currentHash: string | null } | { ok: false; conflict: false; errors: string[] };

export class EditorSaves {
  constructor(
    private readonly queue: ProjectQueue,
    private readonly store: () => FileStore,
    /** Called after a successful save (C-05: index.sync(project)). */
    private readonly onSaved: (project: string, relPath: string) => void = () => undefined,
  ) {}

  /** Save `text` to apps/<project>/<rel> if the file still has `expectedHash` (null: new file). */
  save(project: string, rel: string, expectedHash: string | null, text: string): Promise<SaveResult> {
    return this.queue.run(project, async () => {
      const relPath = projectRelPath(project, rel);
      const store = this.store();
      const problems = validateText(relPath, text);
      if (problems.length) return { ok: false, conflict: false, errors: problems };
      try {
        await assertUnchanged(store, relPath, expectedHash);
      } catch (e) {
        if (e instanceof ConflictError) return { ok: false, conflict: true, currentHash: e.actual };
        throw e;
      }
      await store.writeAtomic(relPath, text);
      this.onSaved(project, relPath);
      return { ok: true, hash: hashText(text) };
    });
  }
}

/** apps/<project>/<rel> for an editable path; refuses anything outside the project's editable folders. */
export function projectRelPath(project: string, rel: string, allowed: RegExp[] = EDITABLE): string {
  if (!isValidSlug(project)) throw new Error('invalid project slug');
  const parts = rel.split(/[\\/]/);
  if (rel.length === 0 || rel.length > 400 || parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\0')) || /^[A-Za-z]:/.test(rel)) {
    throw new Error(`refused path "${rel}"`);
  }
  const clean = parts.join('/');
  if (!allowed.some((re) => re.test(clean))) throw new Error(`"${clean}" cannot be edited here`);
  return `apps/${project}/${clean}`;
}

/** Data files (test cases) must parse and match their schema; the text is saved as typed. */
export function validateText(relPath: string, text: string): string[] {
  const c = classifyDataFile(relPath);
  if (!c) return [];
  let data: unknown;
  try {
    data = parseYaml(text, { uniqueKeys: true, maxAliasCount: 100 });
  } catch (e) {
    return [`not valid YAML: ${(e as Error).message.split('\n')[0]}`];
  }
  const r = validateData(c.kind, data);
  if (!r.ok) return new DataFileError(relPath, r.errors).errors.map((x) => `${x.path} ${x.message}`);
  if (c.kind === 'testCase' && (data as { id?: unknown }).id !== relPath.split('/').pop()!.replace(/\.yaml$/, '')) return ['/id must match the file name'];
  return [];
}
