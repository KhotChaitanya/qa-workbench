// JobRunner (C-06a, FRS §3.3, design §2 flows 2 and 9): queue for background jobs with named locks.
// - Each job type declares the locks it needs. AI jobs and source sync both take `project:<slug>`, so
//   at most one of them runs per project; other types (runs, role/device locks later) add their own keys.
// - Order is first come, first served per lock: a queued job does not overtake an earlier queued job
//   that wants one of the same locks, so a stream of short jobs cannot starve a long one.
// - A job gets an AbortSignal (cancel, app quit), a log, progress and askUser (status waiting-for-user).
//   Process spawning and tree kill are C-06b; timeouts, masking and orphan sweep are C-06c.
// - A failing job, or a failing event listener, never throws out of the runner.
import { randomUUID } from 'node:crypto';
import { Masker } from './masker';
import type { PidRegistry } from './pidRegistry';

export type JobStatus = 'queued' | 'running' | 'waiting-for-user' | 'succeeded' | 'failed' | 'cancelled';
const FINISHED: ReadonlySet<JobStatus> = new Set(['succeeded', 'failed', 'cancelled']);

export interface JobPrompt {
  promptId: string;
  message: string;
  /** Masked input (OTP, password): the value never enters the job log. */
  secret: boolean;
}

export interface JobInfo {
  id: string;
  type: string;
  project: string | null;
  status: JobStatus;
  locks: string[];
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  progress: number | null;
  prompt: JobPrompt | null;
  error: string | null;
  result: unknown;
  /**
   * Set while the job is parked (JobWaitError): it ended without finishing, holds no locks and shows as
   * waiting-for-user until retry() starts a fresh job for it or cancel() ends it. `until` is when a retry
   * makes sense (ISO), if known.
   */
  parked: { message: string; until: string | null } | null;
  /** The parked job this job retries. */
  retryOf: string | null;
}

export type JobEvent =
  | { kind: 'status'; job: JobInfo }
  | { kind: 'log'; jobId: string; line: string }
  | { kind: 'progress'; jobId: string; progress: number };

export interface JobContext<P> {
  jobId: string;
  project: string | null;
  params: P;
  /** Aborted on cancel or app quit. Jobs must stop promptly and leave no partial data files. */
  signal: AbortSignal;
  log(line: string): void;
  /** 0..1 */
  progress(value: number): void;
  /** Ask the QA for input; the job shows as waiting-for-user until respond() or cancel. Secret answers are masked. */
  askUser(message: string, opts?: { secret?: boolean }): Promise<string>;
  /** Mask this value (password, OTP, token) in the job log, events and error from now on. */
  mask(value: string): void;
  /** Record a running process tree in a PID file (orphan sweep). Returns the function that removes it. */
  trackProcess(pid: number): Promise<(opts?: { killLeftovers?: boolean }) => Promise<void>>;
}

export interface JobDefinition<P = unknown, R = unknown> {
  /** Lock keys for one job, e.g. ['project:demo']. */
  locks(project: string | null, params: P): string[];
  /** False for read-only work (e.g. Jira refresh into userData); such jobs may run in read-only mode. */
  writesData: boolean;
  run(ctx: JobContext<P>): Promise<R>;
}

export class JobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobError';
  }
}

/**
 * Thrown by a job that cannot go on now but may later (design §3.1: Claude usage limit). The job parks
 * as waiting-for-user without its locks; retry() re-queues it as a fresh job (FRS §3.4).
 */
export class JobWaitError extends JobError {
  constructor(
    message: string,
    readonly until: Date | null = null,
  ) {
    super(message);
    this.name = 'JobWaitError';
  }
}

/** The project lock shared by AI jobs and source sync (FRS §3.3). */
export const projectLock = (project: string): string => `project:${project}`;

interface Job {
  info: JobInfo;
  def: JobDefinition<unknown, unknown>;
  params: unknown;
  log: string[];
  abort: AbortController;
  pending: { promptId: string; resolve: (v: string) => void; reject: (e: Error) => void } | null;
  masker: Masker;
}

export interface JobRunnerOptions {
  /** Data folder read-only (C-04): jobs that write data are refused. */
  isReadOnly?: () => boolean;
  /** Lines kept per job log (oldest dropped). */
  maxLogLines?: number;
  /** Finished jobs kept for the jobs list. */
  keepFinished?: number;
  now?: () => Date;
  /** Values masked in every job, read when a job starts. Secrets from SecretStore are NOT fed here:
   *  they stay encrypted until used, and the code that decrypts one masks it with ctx.mask(). */
  secretValues?: () => Iterable<string>;
  /** Receives every masked log line and status change (job log files). */
  logSink?: (job: JobInfo, line: string) => void;
  /** PID files for the orphan sweep. */
  pids?: PidRegistry;
}

export class JobRunner {
  private readonly defs = new Map<string, JobDefinition<unknown, unknown>>();
  private readonly jobs = new Map<string, Job>();
  private readonly held = new Set<string>();
  private readonly listeners = new Set<(e: JobEvent) => void>();
  private readonly settled = new Map<string, Promise<JobInfo>>();
  private readonly settle = new Map<string, (i: JobInfo) => void>();
  private closed = false;

  constructor(private readonly o: JobRunnerOptions = {}) {}

  register<P, R>(type: string, def: JobDefinition<P, R>): void {
    if (this.defs.has(type)) throw new Error(`job type "${type}" is already registered`);
    this.defs.set(type, def as JobDefinition<unknown, unknown>);
  }

  onEvent(listener: (e: JobEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Queue a job; it starts as soon as its locks are free. Returns the job id. */
  submit(type: string, project: string | null, params: unknown = {}, retryOf: string | null = null): string {
    if (this.closed) throw new JobError('The app is closing; no new jobs start.');
    const def = this.defs.get(type);
    if (!def) throw new JobError(`Unknown job type "${type}".`);
    if (def.writesData && this.o.isReadOnly?.()) throw new JobError('The data folder is read-only (data from a newer QA Workbench). Update QA Workbench.');
    const locks = [...new Set(def.locks(project, params))].sort();
    const id = randomUUID();
    const job: Job = {
      info: { id, type, project, status: 'queued', locks, createdAt: this.stamp(), startedAt: null, endedAt: null, progress: null, prompt: null, error: null, result: undefined, parked: null, retryOf },
      def,
      params,
      log: [],
      abort: new AbortController(),
      pending: null,
      masker: new Masker(),
    };
    this.jobs.set(id, job);
    this.settled.set(id, new Promise((r) => this.settle.set(id, r)));
    this.emit({ kind: 'status', job: { ...job.info } });
    this.pump();
    return id;
  }

  get(id: string): JobInfo | null {
    const j = this.jobs.get(id);
    return j ? { ...j.info } : null;
  }

  list(): JobInfo[] {
    return [...this.jobs.values()].map((j) => ({ ...j.info }));
  }

  logOf(id: string): string[] {
    return [...(this.jobs.get(id)?.log ?? [])];
  }

  /** Resolves when the job has finished (any final status). */
  wait(id: string): Promise<JobInfo> {
    const p = this.settled.get(id);
    if (!p) return Promise.reject(new JobError(`No job ${id}.`));
    return p;
  }

  /** Answer a job's question. False when the job is not waiting for this prompt. */
  respond(id: string, promptId: string, value: string): boolean {
    const j = this.jobs.get(id);
    if (!j?.pending || j.pending.promptId !== promptId) return false;
    const { resolve } = j.pending;
    if (j.info.prompt?.secret) j.masker.add(value);
    j.pending = null;
    j.info.prompt = null;
    this.setStatus(j, 'running');
    resolve(value);
    return true;
  }

  /**
   * Starts a parked job again as a fresh job with the same type, project and parameters; the parked one
   * ends as cancelled. Returns the new job id, or null when the job is not parked.
   */
  retry(id: string): string | null {
    const j = this.jobs.get(id);
    if (!j?.info.parked) return null;
    const next = this.submit(j.info.type, j.info.project, j.params, id);
    this.finish(j, 'cancelled', `Retried as job ${next}`, undefined);
    return next;
  }

  /** Cancel a job: a queued or parked job ends at once; a running job is aborted and ends when it stops. */
  cancel(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j || FINISHED.has(j.info.status)) return false;
    if (j.info.parked) {
      this.finish(j, 'cancelled', null, undefined);
      return true;
    }
    if (j.info.status === 'queued') {
      j.abort.abort();
      this.finish(j, 'cancelled', null, undefined);
      this.pump();
      return true;
    }
    j.abort.abort();
    j.pending?.reject(new JobError('Cancelled'));
    j.pending = null;
    return true;
  }

  /** App quit: refuse new jobs, cancel everything, wait for running jobs to stop. */
  async shutdown(): Promise<void> {
    this.closed = true;
    const ids = [...this.jobs.values()].filter((j) => !FINISHED.has(j.info.status)).map((j) => j.info.id);
    for (const id of ids) this.cancel(id);
    await Promise.all(ids.map((id) => this.wait(id)));
  }

  private pump(): void {
    const claimed = new Set(this.held);
    for (const j of this.jobs.values()) {
      if (j.info.status !== 'queued') continue;
      const free = j.info.locks.every((l) => !claimed.has(l));
      // Locks of a waiting job are reserved for it, so later jobs cannot overtake it.
      for (const l of j.info.locks) claimed.add(l);
      if (free) this.start(j);
    }
  }

  private start(j: Job): void {
    try {
      for (const v of this.o.secretValues?.() ?? []) j.masker.add(v);
    } catch {
      // a failing secret source must not block the job; its values are simply not known
    }
    for (const l of j.info.locks) this.held.add(l);
    j.info.startedAt = this.stamp();
    this.setStatus(j, 'running');
    const ctx: JobContext<unknown> = {
      jobId: j.info.id,
      project: j.info.project,
      params: j.params,
      signal: j.abort.signal,
      log: (line) => this.appendLog(j, line),
      progress: (value) => {
        if (FINISHED.has(j.info.status)) return;
        j.info.progress = Math.min(1, Math.max(0, value));
        this.emit({ kind: 'progress', jobId: j.info.id, progress: j.info.progress });
      },
      askUser: (message, opts) => this.ask(j, message, opts?.secret ?? false),
      mask: (value) => j.masker.add(value),
      trackProcess: async (pid) => (this.o.pids ? this.o.pids.track(j.info.id, pid) : async () => undefined),
    };
    let run: Promise<unknown>;
    try {
      run = Promise.resolve(j.def.run(ctx));
    } catch (e) {
      run = Promise.reject(e);
    }
    run.then(
      (result) => this.end(j, null, result),
      (e: unknown) => this.end(j, e instanceof Error ? e.message : String(e), undefined, e instanceof JobWaitError ? e : null),
    );
  }

  private end(j: Job, error: string | null, result: unknown, wait: JobWaitError | null = null): void {
    for (const l of j.info.locks) this.held.delete(l);
    if (j.pending) {
      j.pending.reject(new JobError('The job ended'));
      j.pending = null;
    }
    if (j.abort.signal.aborted) this.finish(j, 'cancelled', null, undefined);
    else if (wait) this.park(j, j.masker.mask(wait.message), wait.until);
    else if (error !== null) this.finish(j, 'failed', j.masker.mask(error), undefined);
    else this.finish(j, 'succeeded', null, result);
    this.pump();
  }

  private ask(j: Job, message: string, secret: boolean): Promise<string> {
    if (j.abort.signal.aborted) return Promise.reject(new JobError('Cancelled'));
    if (j.pending) return Promise.reject(new JobError('The job is already waiting for an answer'));
    const promptId = randomUUID();
    const p = new Promise<string>((resolve, reject) => {
      j.pending = { promptId, resolve, reject };
      j.info.prompt = { promptId, message, secret };
      this.setStatus(j, 'waiting-for-user');
    });
    // A job that dropped this promise must not cause an unhandled rejection (which would crash main)
    // when it is rejected on cancel; a job awaiting it still sees the rejection.
    p.catch(() => undefined);
    return p;
  }

  private appendLog(j: Job, line: string): void {
    if (FINISHED.has(j.info.status)) return;
    line = j.masker.mask(line);
    j.log.push(line);
    this.sink(j, line);
    const max = this.o.maxLogLines ?? 5000;
    if (j.log.length > max) j.log.splice(0, j.log.length - max);
    this.emit({ kind: 'log', jobId: j.info.id, line });
  }

  /** Ends a run without finishing the job: no locks, waiting-for-user, until retry() or cancel(). */
  private park(j: Job, message: string, until: Date | null): void {
    j.info.endedAt = this.stamp();
    j.info.error = null;
    j.info.prompt = null;
    j.info.progress = null;
    j.info.parked = { message, until: until && !Number.isNaN(until.getTime()) ? until.toISOString() : null };
    this.setStatus(j, 'waiting-for-user');
  }

  private finish(j: Job, status: JobStatus, error: string | null, result: unknown): void {
    j.info.endedAt = this.stamp();
    j.info.error = error;
    j.info.result = result;
    j.info.prompt = null;
    j.info.parked = null;
    this.setStatus(j, status);
    this.settle.get(j.info.id)?.({ ...j.info });
    this.settle.delete(j.info.id);
    this.prune();
  }

  private prune(): void {
    const keep = this.o.keepFinished ?? 200;
    const done = [...this.jobs.values()].filter((j) => FINISHED.has(j.info.status));
    for (const j of done.slice(0, Math.max(0, done.length - keep))) {
      this.jobs.delete(j.info.id);
      this.settled.delete(j.info.id);
    }
  }

  private setStatus(j: Job, status: JobStatus): void {
    j.info.status = status;
    this.sink(j, `[status] ${status}${j.info.error ? `: ${j.info.error}` : ''}`);
    this.emit({ kind: 'status', job: { ...j.info } });
  }

  private sink(j: Job, line: string): void {
    try {
      this.o.logSink?.({ ...j.info }, line);
    } catch {
      // logging never fails a job
    }
  }

  private emit(e: JobEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        // a broken listener must not break the queue
      }
    }
  }

  private stamp(): string {
    return (this.o.now?.() ?? new Date()).toISOString();
  }
}
