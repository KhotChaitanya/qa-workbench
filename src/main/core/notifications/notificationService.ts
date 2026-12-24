// NotificationService (C-11, PRD §4 notification centre, FRS AC "desktop notification + in-app prompt").
// - One in-memory list for the in-app centre (newest first, capped). It is not persisted: what still
//   needs action after a restart (pending approvals, stuck jobs) is rebuilt by the features that own it.
// - A desktop notification is shown when the app window is not focused, and always for input requests
//   (a paused run waits on the QA). The desktop text is short and never carries job errors: those can
//   hold hosts or paths and a desktop banner is visible on the lock screen.
// - Items with a key replace an earlier item with the same key (one entry per prompt or per job).
// - A failing desktop sink never throws out of add().
import { randomUUID } from 'node:crypto';
import type { JobInfo, JobRunner } from '../jobs/jobRunner';

export type NotificationKind = 'input-needed' | 'job-failed' | 'job-finished' | 'approval-pending' | 'problem';

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  title: string;
  /** In-app text; may hold detail (masked job errors). */
  body: string;
  project: string | null;
  jobId: string | null;
  createdAt: string;
  read: boolean;
  /** The thing it asked for was done or is gone (prompt answered, job cancelled). */
  resolved: boolean;
}

export interface NotificationInput {
  kind: NotificationKind;
  title: string;
  body: string;
  /** Short text for the desktop banner; defaults to a generic line. */
  desktopBody?: string;
  project?: string | null;
  jobId?: string | null;
  /** Same key replaces the earlier entry. */
  key?: string;
}

export interface DesktopSink {
  isSupported(): boolean;
  /** True when a QA Workbench window has focus: the in-app centre is enough then. */
  isAppFocused(): boolean;
  show(n: { title: string; body: string }, onClick: () => void): void;
}

export interface NotificationServiceOptions {
  desktop?: DesktopSink;
  /** Entries kept (oldest dropped). */
  max?: number;
  now?: () => Date;
  /** Called when the user clicks a desktop notification (focus the window). */
  onActivate?: (n: AppNotification) => void;
}

const DEFAULT_DESKTOP_BODY = 'Open QA Workbench for details.';

export class NotificationService {
  private items: AppNotification[] = [];
  private readonly keys = new Map<string, string>(); // key -> id

  constructor(private readonly o: NotificationServiceOptions = {}) {}

  add(input: NotificationInput): AppNotification {
    const n: AppNotification = {
      id: randomUUID(),
      kind: input.kind,
      title: clip(input.title, 200),
      body: clip(input.body, 2000),
      project: input.project ?? null,
      jobId: input.jobId ?? null,
      createdAt: (this.o.now?.() ?? new Date()).toISOString(),
      read: false,
      resolved: false,
    };
    if (input.key !== undefined) {
      const old = this.keys.get(input.key);
      if (old) this.items = this.items.filter((i) => i.id !== old);
      this.keys.set(input.key, n.id);
    }
    this.items.unshift(n);
    const max = this.o.max ?? 200;
    if (this.items.length > max) {
      const dropped = new Set(this.items.splice(max).map((i) => i.id));
      for (const [k, id] of this.keys) if (dropped.has(id)) this.keys.delete(k);
    }
    this.toDesktop(n, input.desktopBody ?? DEFAULT_DESKTOP_BODY);
    return { ...n };
  }

  /** Marks the entry with this key resolved (and read). False when there is none. */
  resolve(key: string): boolean {
    const id = this.keys.get(key);
    const n = id ? this.items.find((i) => i.id === id) : undefined;
    if (!n) return false;
    n.resolved = true;
    n.read = true;
    return true;
  }

  list(): AppNotification[] {
    return this.items.map((i) => ({ ...i }));
  }

  unread(): number {
    return this.items.filter((i) => !i.read).length;
  }

  /** Mark these entries read; all of them when ids is omitted. Returns the unread count. */
  markRead(ids?: readonly string[]): number {
    const set = ids ? new Set(ids) : null;
    for (const i of this.items) if (!set || set.has(i.id)) i.read = true;
    return this.unread();
  }

  private toDesktop(n: AppNotification, body: string): void {
    const d = this.o.desktop;
    try {
      if (!d?.isSupported()) return;
      if (n.kind !== 'input-needed' && d.isAppFocused()) return;
      d.show({ title: n.title, body: clip(body, 200) }, () => {
        const cur = this.items.find((i) => i.id === n.id);
        if (cur) cur.read = true;
        this.o.onActivate?.({ ...(cur ?? n) });
      });
    } catch {
      // the in-app entry is already there; a broken desktop sink must not fail the caller
    }
  }
}

export interface JobNotifyOptions {
  /** Human name for a job type, e.g. 'runtime.install' -> 'Test runtime install'. */
  label?: (type: string) => string;
  /** Job types that never notify on success (frequent background work). */
  quietOnSuccess?: ReadonlySet<string>;
}

/** Turns job status changes into notifications. Returns the unsubscribe function. */
export function notifyJobs(runner: Pick<JobRunner, 'onEvent'>, svc: NotificationService, opts: JobNotifyOptions = {}): () => void {
  const label = (t: string) => opts.label?.(t) ?? t;
  // Last prompt per job, so the request is marked resolved once the job moves on.
  const openPrompt = new Map<string, string>();
  const closePrompt = (job: JobInfo) => {
    const key = openPrompt.get(job.id);
    if (key && job.prompt?.promptId !== key.slice('prompt:'.length)) {
      svc.resolve(key);
      openPrompt.delete(job.id);
    }
  };
  return runner.onEvent((e) => {
    if (e.kind !== 'status') return;
    const job = e.job;
    closePrompt(job);
    switch (job.status) {
      case 'waiting-for-user': {
        if (job.parked) {
          // Parked (e.g. AI quota reached): no question to answer; the QA retries or cancels it.
          const key = `parked:${job.id}`;
          openPrompt.set(job.id, key);
          const until = job.parked.until ? ` (from ${job.parked.until})` : '';
          svc.add({ kind: 'input-needed', key, title: `${label(job.type)} is waiting`, body: `${job.parked.message}${until}`, desktopBody: job.parked.message, project: job.project, jobId: job.id });
          return;
        }
        if (!job.prompt) return;
        const key = `prompt:${job.prompt.promptId}`;
        openPrompt.set(job.id, key);
        svc.add({
          kind: 'input-needed',
          key,
          title: `${label(job.type)} needs your input`,
          body: job.prompt.message,
          desktopBody: job.prompt.message,
          project: job.project,
          jobId: job.id,
        });
        return;
      }
      case 'failed':
        svc.add({ kind: 'job-failed', key: `job:${job.id}`, title: `${label(job.type)} failed`, body: job.error ?? 'Unknown error', project: job.project, jobId: job.id });
        return;
      case 'succeeded':
        if (opts.quietOnSuccess?.has(job.type)) return;
        svc.add({ kind: 'job-finished', key: `job:${job.id}`, title: `${label(job.type)} finished`, body: 'Completed successfully.', desktopBody: 'Completed successfully.', project: job.project, jobId: job.id });
        return;
      default:
        // queued, running, cancelled: the user started or stopped it, nothing to tell
        return;
    }
  });
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
