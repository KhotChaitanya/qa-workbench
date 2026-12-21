// Messages between the main process (GuardService) and the guard worker (utilityProcess).
import type { ScopeOptions, ScopeSummary } from './guardCore';

export type GuardRequest = { op: 'start'; opts: ScopeOptions } | { op: 'stop'; scope: string } | { op: 'ping' };

export interface GuardResults {
  start: { ports: number[] };
  stop: ScopeSummary;
  ping: { scopes: string[] };
}

export type GuardOp = GuardRequest['op'];
export type GuardRequestOf<O extends GuardOp> = Extract<GuardRequest, { op: O }>;

export type GuardMessage = { id: number; req: GuardRequest };
export type GuardReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/** Answer one request with the engine. Shared by the worker entry and tests. */
export async function handleGuardRequest(
  core: { start(o: ScopeOptions): Promise<{ ports: number[] }>; stop(s: string): Promise<ScopeSummary>; scopeNames(): string[] },
  req: GuardRequest,
): Promise<unknown> {
  switch (req.op) {
    case 'start':
      return core.start(req.opts);
    case 'stop':
      return core.stop(req.scope);
    case 'ping':
      return { scopes: core.scopeNames() };
    default:
      throw new Error('unknown guard request');
  }
}
