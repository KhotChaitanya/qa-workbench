// IndexService (C-05): main-process client of the index worker. Starts the worker on demand, matches
// replies to requests, times requests out (killing a stuck worker), restarts after a crash and reopens
// the last data folder, and passes newer-format files found by a sync to the SchemaVersionGate (C-04).
import type { SchemaVersionGate } from '../schemaVersionGate';
import type { SyncSummary } from './indexDb';
import type { IndexOp, IndexResults, RequestOf, WorkerMessage, WorkerReply } from './protocol';

export interface WorkerPort {
  postMessage(m: WorkerMessage): void;
  onMessage(cb: (r: WorkerReply) => void): void;
  onExit(cb: (code: number) => void): void;
  kill(): void;
}

export interface IndexState {
  state: 'not-open' | 'syncing' | 'ready' | 'error';
  error: string | null;
  lastSync: SyncSummary | null;
}

export interface IndexServiceOptions {
  dbPath: string;
  gate?: SchemaVersionGate;
  /** Timeout for a sync; other requests get queryTimeoutMs. */
  syncTimeoutMs?: number;
  queryTimeoutMs?: number;
}

export class IndexService {
  private port: WorkerPort | null = null;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private nextId = 1;
  private dataRoot: string | null = null;
  private opened = false;
  private syncing: Promise<SyncSummary> | null = null;
  private current: IndexState = { state: 'not-open', error: null, lastSync: null };

  constructor(private readonly spawn: () => WorkerPort, private readonly o: IndexServiceOptions) {}

  get status(): IndexState {
    return { ...this.current };
  }

  /** Point the index at a data folder and bring it up to date. */
  async open(dataRoot: string): Promise<SyncSummary> {
    this.dataRoot = dataRoot;
    this.opened = false;
    this.syncing = null; // a sync still running for the previous folder is not reused
    return this.sync();
  }

  /** Re-read changed files (all projects, or one). Concurrent calls share one full sync. */
  sync(project?: string): Promise<SyncSummary> {
    if (project === undefined && this.syncing) return this.syncing;
    const run = (async () => {
      this.current = { ...this.current, state: 'syncing', error: null };
      try {
        const summary = await this.request({ op: 'sync', project }, this.o.syncTimeoutMs ?? 300_000);
        for (const n of summary.newer) this.o.gate?.report(n.relPath, n.found);
        this.current = { state: 'ready', error: null, lastSync: summary };
        return summary;
      } catch (e) {
        this.current = { ...this.current, state: 'error', error: (e as Error).message };
        throw e;
      }
    })();
    if (project === undefined) {
      this.syncing = run;
      void run.finally(() => {
        if (this.syncing === run) this.syncing = null;
      }).catch(() => undefined);
    }
    return run;
  }

  /** Send a request; opens the worker and the index first when needed. */
  async request<O extends IndexOp>(req: RequestOf<O>, timeoutMs = this.o.queryTimeoutMs ?? 30_000): Promise<IndexResults[O]> {
    if (req.op !== 'open' && req.op !== 'close' && !this.opened) {
      if (!this.dataRoot) throw new Error('index not open: no data folder');
      await this.send({ op: 'open', dbPath: this.o.dbPath, dataRoot: this.dataRoot }, this.o.queryTimeoutMs ?? 30_000);
      this.opened = true;
    }
    return this.send(req, timeoutMs) as Promise<IndexResults[O]>;
  }

  dispose(): void {
    const port = this.port;
    if (!port) return;
    this.drop(port, 'index worker stopped');
    port.kill();
  }

  /** Forget a worker: its index must be opened again and its pending requests fail. */
  private drop(port: WorkerPort, reason: string): void {
    if (this.port !== port) return;
    this.port = null;
    this.opened = false;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private ensurePort(): WorkerPort {
    if (this.port) return this.port;
    const port = this.spawn();
    port.onMessage((r) => {
      const p = this.pending.get(r.id);
      if (!p) return;
      this.pending.delete(r.id);
      clearTimeout(p.timer);
      if (r.ok) p.resolve(r.result);
      else p.reject(new Error(r.error));
    });
    port.onExit((code) => this.drop(port, `index worker stopped (exit code ${code})`));
    this.port = port;
    return port;
  }

  private send(req: WorkerMessage['req'], timeoutMs: number): Promise<unknown> {
    const port = this.ensurePort();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`index request "${req.op}" timed out after ${timeoutMs} ms`));
        // A stuck worker is replaced on the next request; its other requests fail now.
        if (this.port === port) {
          this.drop(port, `index worker replaced after a timeout`);
          port.kill();
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      port.postMessage({ id, req });
    });
  }
}
