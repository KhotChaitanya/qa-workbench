// workbench.yaml writes from Settings (F1-06b) and the excluded-files editor (F1-05b).
// Every update runs in one queue per file, re-checks that the file is still what the editor read
// (hash), applies only its own fields to the current content and validates the result. So two editors
// can never interleave a read and a write and lose each other's change.
import { assertUnchanged, currentHash } from '../approvals/projectQueue';
import type { FileStore } from '../fileStore';
import { validateData, type DataOf } from '../schemas';

export const WORKBENCH_FILE = 'workbench.yaml';
const tails = new Map<string, Promise<unknown>>();

export class WorkbenchInvalid extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join('; '));
    this.name = 'WorkbenchInvalid';
  }
}

/** Current workbench.yaml (defaults filled) and the hash an editor quotes back. */
export async function readWorkbench(store: FileStore): Promise<{ wb: DataOf<'workbench'>; hash: string | null }> {
  return { wb: await store.readData('workbench', WORKBENCH_FILE), hash: await currentHash(store, WORKBENCH_FILE) };
}

/**
 * Applies `change` to the current workbench.yaml if its hash is still `expectedHash`; returns the new hash.
 * Throws ConflictError (file changed since read) or WorkbenchInvalid (result fails the schema; nothing written).
 */
export function updateWorkbench(store: FileStore, expectedHash: string | null, change: (wb: DataOf<'workbench'>) => unknown): Promise<string | null> {
  const key = store.resolve(WORKBENCH_FILE);
  const task = (tails.get(key) ?? Promise.resolve()).then(async () => {
    await assertUnchanged(store, WORKBENCH_FILE, expectedHash);
    const next = change(await store.readData('workbench', WORKBENCH_FILE));
    const v = validateData('workbench', next);
    if (!v.ok) throw new WorkbenchInvalid(v.errors.map((e) => `${e.path || '/'} ${e.message}`));
    await store.writeData('workbench', WORKBENCH_FILE, v.value);
    return currentHash(store, WORKBENCH_FILE);
  });
  const tail = task.catch(() => undefined);
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return task;
}
