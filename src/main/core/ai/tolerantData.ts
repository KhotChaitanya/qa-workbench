// Convenience files in userData that must never block AI: the usage ledger (UA-09) and the fallback
// answers (UA-08b), Universal AI design §3.10, §3.4d.
// - Missing -> empty.
// - Saved by a newer app -> left untouched (C-04: the store is read-only then) and empty in memory.
// - Damaged -> kept aside as <name>.damaged-<time>.json (best effort) and empty, so a new file starts.
import type { FileStore } from '../fileStore';
import { NewerSchemaError } from '../schemaVersionGate';
import type { DataKind, DataOf } from '../schemas';

export interface TolerantReadOptions {
  /** What the file is, for warnings: e.g. "AI usage ledger". */
  what: string;
  /** What a newer file means for this app: e.g. "usage is not recorded". */
  newerEffect: string;
  now: Date;
  /** For problems that repeat on every read (a newer file, a folder that cannot be written). */
  warnOnce: (kind: 'newer' | 'aside', msg: string) => void;
  warn: (msg: string) => void;
}

export async function readTolerant<K extends DataKind>(store: FileStore, kind: K, file: string, empty: () => DataOf<K>, o: TolerantReadOptions): Promise<DataOf<K>> {
  try {
    return await store.readData(kind, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty();
    if (e instanceof NewerSchemaError) {
      o.warnOnce('newer', `${file} was saved by a newer QA Workbench; it is left untouched and ${o.newerEffect}.`);
      return empty();
    }
    const aside = `${file.replace(/\.json$/, '')}.damaged-${o.now.toISOString().replace(/[:.]/g, '-')}.json`;
    try {
      const text = await store.readText(file).catch(() => '');
      await store.writeAtomic(aside, text);
      await store.removeFile(file);
      o.warn(`${o.what} could not be read (${(e as Error).message.slice(0, 200)}); kept as ${aside}, a new one starts.`);
    } catch (e2) {
      o.warnOnce('aside', `${o.what} could not be read and could not be kept aside: ${(e2 as Error).message.slice(0, 200)}`);
    }
    return empty();
  }
}
