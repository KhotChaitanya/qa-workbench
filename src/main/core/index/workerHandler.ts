// Index worker logic (C-05). Runs inside the utilityProcess; kept free of Electron so tests can call it.
// Requests are handled one at a time (the caller serialises them), so the index has a single writer.
import { FileStore } from '../fileStore';
import { NewerSchemaError } from '../schemaVersionGate';
import { IndexDb, type ReadFn } from './indexDb';
import type { IndexOp, IndexRequest, IndexResults, RequestOf } from './protocol';
import { listDataFiles } from './scanner';

export type WorkerHandler = <O extends IndexOp>(req: RequestOf<O>) => Promise<IndexResults[O]>;

export function createWorkerHandler(): WorkerHandler {
  let db: IndexDb | null = null;
  let store: FileStore | null = null;

  const read: ReadFn = async (kind, relPath) => {
    try {
      return { state: 'ok', data: await store!.readData(kind, relPath) };
    } catch (e) {
      if (e instanceof NewerSchemaError) return { state: 'newer', found: e.found };
      return { state: 'invalid', error: e instanceof Error ? e.message : String(e) };
    }
  };
  const need = (): IndexDb => {
    if (!db) throw new Error('index not open');
    return db;
  };

  const handle = async (req: IndexRequest): Promise<IndexResults[IndexOp]> => {
    switch (req.op) {
      case 'open':
        db?.close();
        db = new IndexDb(req.dbPath, req.dataRoot);
        store = new FileStore(req.dataRoot);
        return { rebuilt: db.fresh };
      case 'sync':
        return need().sync(await listDataFiles(store!.root, req.project), read, req.project);
      case 'stats':
        return need().stats();
      case 'problems':
        return need().problems(req.limit);
      case 'projects':
        return need().projects();
      case 'testCases':
        return need().testCases(req.project);
      case 'runs':
        return need().runs(req.project, req.limit);
      case 'close':
        db?.close();
        db = null;
        return null;
    }
  };
  return handle as WorkerHandler;
}
