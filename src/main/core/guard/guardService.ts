// GuardService (C-09a): main-process client of the guard worker.
// - start(scope) returns one port per consumer and the scope's control channel (port + token, a secret
//   of the run: hand it only to that run's fixture); stop(scope) closes them and returns the summary.
// - Fail closed: when the worker exits, every running scope is marked unavailable and its owner is told
//   through onUnavailable (the run or agent job must stop: its browsers can no longer reach anything).
//   Scopes are never restarted silently on a new worker; a later start() spawns a fresh worker.
import type { ScopeOptions, ScopeSummary, StartResult } from './guardCore';
import type { GuardMessage, GuardOp, GuardReply, GuardRequestOf, GuardResults } from './protocol';

export interface GuardWorkerPort {
  postMessage(m: GuardMessage): void;
  onMessage(cb: (r: GuardReply) => void): void;
  onExit(cb: (code: number) => void): void;
  kill(): void;
}

export interface GuardServiceOptions {
  requestTimeoutMs?: number;
  /** Called once per running scope when the worker dies. */
  onUnavailable?: (scope: string, reason: string) => void;
}

export class GuardService {
  private port: GuardWorkerPort | null = null;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private nextId = 1;
  /** Running scopes on the current worker. */
  private readonly active = new Set<string>();
  /** Scopes whose worker died; their stop() returns at once. */
  private readonly lost = new Map<string, string>();

  constructor(private readonly spawn: () => GuardWorkerPort, private readonly o: GuardServiceOptions = {}) {}

  async start(opts: ScopeOptions): Promise<StartResult> {
    if (this.active.has(opts.scope)) throw new Error(`scope ${opts.scope} is already running`);
    this.lost.delete(opts.scope);
    const port = this.ensurePort();
    this.active.add(opts.scope);
    try {
      const r = await this.send(port, { op: 'start', opts });
      if (this.port !== port) throw new Error('guard stopped while starting');
      return r;
    } catch (e) {
      this.active.delete(opts.scope);
      this.lost.delete(opts.scope);
      throw e;
    }
  }

  /** Stop a scope. A scope lost with its worker returns an empty summary and the loss reason. */
  async stop(scope: string): Promise<ScopeSummary & { lost?: string }> {
    const reason = this.lost.get(scope);
    if (reason !== undefined) {
      this.lost.delete(scope);
      return { hostsContacted: [], blocked: [], lost: reason };
    }
    if (!this.active.has(scope) || !this.port) return { hostsContacted: [], blocked: [] };
    const port = this.port;
    try {
      return await this.send(port, { op: 'stop', scope });
    } finally {
      this.active.delete(scope);
    }
  }

  /** True while the scope's listeners are up as far as this service knows. */
  isAvailable(scope: string): boolean {
    return this.active.has(scope) && this.port !== null;
  }

  runningScopes(): string[] {
    return [...this.active];
  }

  dispose(): void {
    const port = this.port;
    if (!port) return;
    this.drop(port, 'guard stopped');
    port.kill();
  }

  private drop(port: GuardWorkerPort, reason: string): void {
    if (this.port !== port) return;
    this.port = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
    const scopes = [...this.active];
    this.active.clear();
    for (const s of scopes) {
      this.lost.set(s, reason);
      try {
        this.o.onUnavailable?.(s, reason);
      } catch {
        // a failing listener must not stop the others from being told
      }
    }
  }

  private ensurePort(): GuardWorkerPort {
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
    port.onExit((code) => this.drop(port, `production guard stopped (exit code ${code})`));
    this.port = port;
    return port;
  }

  private send<O extends GuardOp>(port: GuardWorkerPort, req: GuardRequestOf<O>): Promise<GuardResults[O]> {
    const id = this.nextId++;
    const timeoutMs = this.o.requestTimeoutMs ?? 15_000;
    return new Promise<GuardResults[O]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`guard request "${req.op}" timed out after ${timeoutMs} ms`));
        // A stuck guard cannot be trusted to enforce anything: kill it, so its listeners vanish.
        if (this.port === port) {
          this.drop(port, 'production guard replaced after a timeout');
          port.kill();
        }
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      port.postMessage({ id, req });
    });
  }
}
