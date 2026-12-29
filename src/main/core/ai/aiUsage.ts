// AI usage ledger and daily cap (UA-09; Universal AI design §3.10, G3 M7, G3r m9).
// - userData/ai-usage.json: per API profile, per local calendar day (the machine's time zone): input
//   (uncached), cached input, cache-write and output tokens and requests; the last 31 days are kept;
//   plus the last quota event per profile.
// - Writes run on the AI settings queue (shared with AiProfiles). Claude Code jobs are never recorded:
//   callers record API profiles only (G3r m9).
// - The ledger is a convenience, not a record anyone relies on, so AI is never blocked by it: a damaged
//   file is kept aside as ai-usage.damaged-<time>.json (best effort) and a new ledger starts; a file from a
//   newer app is never touched (C-04: the store is read-only then) and counts start from zero in memory;
//   `record` and `recordQuota` never reject (a failed write is a warning).
import type { FileStore } from '../fileStore';
import { NewerSchemaError } from '../schemaVersionGate';
import type { DataOf } from '../schemas';
import type { Usage } from './engine/types';
import type { SerialQueue } from './aiProfiles';

export const AI_USAGE_FILE = 'ai-usage.json';
export const KEEP_DAYS = 31;

export interface DayCounts {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  requests: number;
}

export interface LastQuota {
  at: string;
  resetsAt: string | null;
}

export type CapCheck = { reached: false; used: number } | { reached: true; used: number; resetsAt: string };

type UsageFile = DataOf<'aiUsage'>;

const zero = (): DayCounts => ({ inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, requests: 0 });

/** YYYY-MM-DD of the local calendar day. */
export function localDay(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The next local midnight after `d`. */
export function nextLocalMidnight(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
}

/** Tokens a day counts against the cap: the full prompt (uncached + cache reads + cache writes) plus output (G3r M5). */
export function capTokens(c: DayCounts): number {
  return c.inputTokens + c.cachedInputTokens + c.cacheWriteTokens + c.outputTokens;
}

export class AiUsageLedger {
  constructor(
    /** FileStore on userData. */
    private readonly userStore: FileStore,
    private readonly queue: SerialQueue,
    private readonly o: { now?: () => Date; warn?: (msg: string) => void } = {},
  ) {}

  private readonly warned = new Set<string>();

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  /** One warning per kind of problem, so a read-only folder does not repeat it on every response. */
  private warnOnce(kind: string, msg: string): void {
    if (this.warned.has(kind)) return;
    this.warned.add(kind);
    (this.o.warn ?? console.warn)(msg);
  }

  /** Runs a ledger write; a failure is a warning, never an error for the job. */
  private write(change: (f: UsageFile) => void): Promise<void> {
    return this.queue.run(async () => {
      try {
        const f = await this.load();
        change(f);
        await this.userStore.writeData('aiUsage', AI_USAGE_FILE, f);
      } catch (e) {
        this.warnOnce('write', `AI usage could not be recorded: ${(e as Error).message.slice(0, 200)}`);
      }
    });
  }

  /** Adds one response's usage to today's counts of the profile and drops days older than 31. */
  record(profileId: string, usage: Usage): Promise<void> {
    return this.write((f) => {
      const day = localDay(this.now());
      const entry = (f.profiles[profileId] ??= { days: {} });
      const c = entry.days[day] ?? zero();
      entry.days[day] = {
        inputTokens: c.inputTokens + usage.input,
        cachedInputTokens: c.cachedInputTokens + usage.cachedInput,
        cacheWriteTokens: c.cacheWriteTokens + usage.cacheWrite,
        outputTokens: c.outputTokens + usage.output,
        requests: c.requests + 1,
      };
      this.prune(f);
    });
  }

  /** Records a quota or usage-limit event of the profile (shown in AI status). */
  recordQuota(profileId: string, resetsAt: number | null): Promise<void> {
    return this.write((f) => {
      const entry = (f.profiles[profileId] ??= { days: {} });
      entry.lastQuota = { at: this.now().toISOString(), ...(resetsAt !== null ? { resetsAt: new Date(resetsAt).toISOString() } : {}) };
    });
  }

  today(profileId: string): Promise<DayCounts> {
    return this.queue.run(async () => (await this.load()).profiles[profileId]?.days[localDay(this.now())] ?? zero());
  }

  lastQuota(profileId: string): Promise<LastQuota | null> {
    return this.queue.run(async () => {
      const q = (await this.load()).profiles[profileId]?.lastQuota;
      return q ? { at: q.at, resetsAt: q.resetsAt ?? null } : null;
    });
  }

  /** Whether today's tokens reached the profile's daily cap (off when `cap` is undefined); resets at local midnight. */
  async capCheck(profileId: string, cap: number | undefined): Promise<CapCheck> {
    const used = capTokens(await this.today(profileId));
    if (cap === undefined || used < cap) return { reached: false, used };
    return { reached: true, used, resetsAt: nextLocalMidnight(this.now()).toISOString() };
  }

  private prune(f: UsageFile): void {
    const now = this.now();
    const oldest = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (KEEP_DAYS - 1)));
    for (const entry of Object.values(f.profiles)) {
      for (const day of Object.keys(entry.days)) if (day < oldest) delete entry.days[day];
    }
  }

  private async load(): Promise<UsageFile> {
    try {
      return await this.userStore.readData('aiUsage', AI_USAGE_FILE);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, profiles: {} };
      if (e instanceof NewerSchemaError) {
        this.warnOnce('newer', `${AI_USAGE_FILE} was saved by a newer QA Workbench; it is left untouched and usage is not recorded.`);
        return { schemaVersion: 1, profiles: {} };
      }
      // Damaged: keep it aside (best effort) and start a new ledger.
      const aside = `ai-usage.damaged-${this.now().toISOString().replace(/[:.]/g, '-')}.json`;
      try {
        const text = await this.userStore.readText(AI_USAGE_FILE).catch(() => '');
        await this.userStore.writeAtomic(aside, text);
        await this.userStore.removeFile(AI_USAGE_FILE);
        (this.o.warn ?? console.warn)(`AI usage ledger could not be read (${(e as Error).message.slice(0, 200)}); kept as ${aside}, a new one starts.`);
      } catch (e2) {
        this.warnOnce('aside', `AI usage ledger could not be read and could not be kept aside: ${(e2 as Error).message.slice(0, 200)}`);
      }
      return { schemaVersion: 1, profiles: {} };
    }
  }
}
