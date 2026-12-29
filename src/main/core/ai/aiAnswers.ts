// Turns answered by a provider fallback model, per proposal (UA-08b; Universal AI design §3.4d, G3r M2).
// - userData/ai-answers.json, this machine only: proposal.json keeps its schema, which older app
//   versions in the same data folder share. The proposal review screen warns from it (UA-12); a teammate
//   reviewing on another machine does not see the warning (known limit, §3.4d).
// - Written only for a job in which at least one turn was answered by a fallback model (the Anthropic
//   refusal fallback, D-6). The newest 500 proposals are kept.
// - Never blocks AI, like the usage ledger: missing, newer or damaged files are handled by readTolerant,
//   and `record` never rejects (a failed write is a warning).
import type { FileStore } from '../fileStore';
import type { DataOf } from '../schemas';
import { AI_ANSWERS_MAX } from '../schemas/ai';
import type { SerialQueue } from './aiProfiles';
import { readTolerant } from './tolerantData';

export const AI_ANSWERS_FILE = 'ai-answers.json';

export interface FallbackAnswers {
  at: string;
  profileId: string;
  /** The profile's model, which declined. */
  model: string;
  turns: number;
  fallbackTurns: number;
  /** Fallback model -> turns it answered. */
  answeredBy: Record<string, number>;
}

type AnswersFile = DataOf<'aiAnswers'>;

export class AiAnswers {
  constructor(
    /** FileStore on userData. */
    private readonly userStore: FileStore,
    /** The AI settings queue (shared with profiles and the usage ledger). */
    private readonly queue: SerialQueue,
    private readonly o: { now?: () => Date; warn?: (msg: string) => void } = {},
  ) {}

  private readonly warned = new Set<string>();

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private warnOnce(kind: string, msg: string): void {
    if (this.warned.has(kind)) return;
    this.warned.add(kind);
    (this.o.warn ?? console.warn)(msg);
  }

  /** Records the fallback answers of a proposal's job; keeps the newest 500 proposals. Never rejects. */
  record(proposalId: string, entry: Omit<FallbackAnswers, 'at'>): Promise<void> {
    return this.queue.run(async () => {
      try {
        const f = await this.load();
        f.proposals[proposalId] = { at: this.now().toISOString(), ...entry };
        const ids = Object.keys(f.proposals);
        if (ids.length > AI_ANSWERS_MAX) {
          // ISO times in UTC sort as text.
          const newest = ids.sort((a, b) => f.proposals[b]!.at.localeCompare(f.proposals[a]!.at)).slice(0, AI_ANSWERS_MAX);
          f.proposals = Object.fromEntries(newest.map((id) => [id, f.proposals[id]!]));
        }
        await this.userStore.writeData('aiAnswers', AI_ANSWERS_FILE, f);
      } catch (e) {
        this.warnOnce('write', `AI fallback answers could not be recorded: ${(e as Error).message.slice(0, 200)}`);
      }
    });
  }

  /** The fallback answers of a proposal's job; null when none were recorded on this machine. */
  get(proposalId: string): Promise<FallbackAnswers | null> {
    return this.queue.run(async () => (await this.load()).proposals[proposalId] ?? null);
  }

  private load(): Promise<AnswersFile> {
    return readTolerant(this.userStore, 'aiAnswers', AI_ANSWERS_FILE, () => ({ schemaVersion: 1, proposals: {} }), {
      what: 'AI fallback answers file',
      newerEffect: 'fallback answers are not recorded',
      now: this.now(),
      warnOnce: (kind, msg) => this.warnOnce(kind, msg),
      warn: (msg) => (this.o.warn ?? console.warn)(msg),
    });
  }
}
