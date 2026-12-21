// utilityProcess entry for the index (C-05, design §3.8): SQLite has its single writer here and
// rebuilds never block the main process. Built as out/main/indexWorker.js.
import { createWorkerHandler } from './core/index/workerHandler';
import type { WorkerMessage, WorkerReply } from './core/index/protocol';

const handle = createWorkerHandler();
let queue: Promise<unknown> = Promise.resolve();

process.parentPort.on('message', (e: Electron.MessageEvent) => {
  const { id, req } = e.data as WorkerMessage;
  // One request at a time, in arrival order.
  queue = queue.then(async () => {
    let reply: WorkerReply;
    try {
      reply = { id, ok: true, result: await handle(req) };
    } catch (err) {
      reply = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    process.parentPort.postMessage(reply);
  });
});
