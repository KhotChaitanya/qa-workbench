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
import { AI_ANSWERS_MAX, MODEL_ID_PATTERN } from '../schemas/ai';
import type { SerialQueue } from './aiProfiles';
import { readTolerant } from './tolerantData';

export const AI_ANSWERS_FILE = 'ai-answers.json';

/** Stored in place of a fallback model name that is not a model id (for example one scrubbed of the API key, UA-12). */
export const UNNAMED_MODEL = 'unnamed-model';
const MODEL_ID = new RegExp(MODEL_ID_PATTERN);

/** Fallback model -> turns, every name a valid model id, so one odd name does not lose the whole record. */
export function storedModelNames(counts: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, n] of Object.entries(counts)) {
    const k = MODEL_ID.test(name) ? name : UNNAMED_MODEL;
    out[k] = (Object.hasOwn(out, k) ? (out[k] ?? 0) : 0) + n;
  }
  return out;
}

/**
 * The review screen's warning (§3.4d, UA-12), e.g. "2 of 5 AI turns were answered by claude-x after
 * claude-sonnet-5-6 declined them (Anthropic's refusal fallback). Check this proposal with extra care."
 */
export function fallbackWarning(f: Pick<FallbackAnswers, 'model' | 'turns' | 'fallbackTurns' | 'answeredBy'>): string {
  const entries = Object.entries(f.answeredBy).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const name = (m: string): string => (m === UNNAMED_MODEL ? 'an unnamed model' : m);
  const parts = entries.length === 1 ? [name(entries[0]![0])] : entries.map(([m, n]) => `${name(m)} (${n})`);
  const by = parts.length <= 1 ? (parts[0] ?? 'another model') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]!}`;
  const one = f.fallbackTurns === 1;
  return `${f.fallbackTurns} of ${f.turns} AI turn${f.turns === 1 ? '' : 's'} ${one ? 'was' : 'were'} answered by ${by} after ${f.model} declined ${one ? 'it' : 'them'} (Anthropic's refusal fallback). Check this proposal with extra care.`;
}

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
