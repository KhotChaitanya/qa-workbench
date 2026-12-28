// Test-case store and lifecycle (F2-04a, FRS FR-06 US-TD-02 AC2-AC3, §3.6, §22).
// - One file per case: apps/<slug>/test-cases/<id>.yaml (testCase schema; id = file name).
// - Ids TC-<APP>-<MODULE>-<NNN> are stable and never reused: the highest number handed out per
//   prefix is kept in apps/<slug>/.test-case-ids.yaml, a file neither the editor nor approvals may
//   write. A new number is above both that record and every case file, so a deleted case's id is
//   not handed out again.
// - Lifecycle: draft -> approved -> automated; stale when a linked flow or requirement changes;
//   retired when removed. The QA approves (draft/stale -> approved), sends a case back to draft,
//   retires and restores (retired -> draft). `automated` and `stale` are set by the app (automation,
//   knowledge changes) through the same transition with actor 'system'.
// - Approval is journaled (ApprovalService, itemType test-case, hash of the case the QA saw); other
//   status changes run on the project queue with the same hash check. Every change appends a history
//   entry; the file is edited in place, so comments and layout are kept.
// - Lists read the files (not the index), so a status changed a moment ago is shown at once.
import { randomUUID } from 'node:crypto';
import { parseDocument, isSeq, stringify } from 'yaml';
import { DataFileError, type FileStore } from '../fileStore';
import type { ApprovalService } from '../approvals/approvalService';
import { ConflictError, currentHash, hashText, validateText, type ProjectQueue } from '../approvals/projectQueue';
import type { DataOf } from '../schemas';

export type TestCase = DataOf<'testCase'>;
export type CaseStatus = TestCase['status'];
export type Actor = 'user' | 'system';

/** Every allowed status change. */
export const TRANSITIONS: Record<CaseStatus, readonly CaseStatus[]> = {
  draft: ['approved', 'retired'],
  approved: ['draft', 'automated', 'stale', 'retired'],
  automated: ['approved', 'stale', 'retired'],
  stale: ['draft', 'approved', 'retired'],
  retired: ['draft'],
};
/** Statuses only the app sets (automation, knowledge changes); a QA reaches the others. */
const SYSTEM_ONLY = new Set<CaseStatus>(['automated', 'stale']);

export const MAX_CASES = 5000;
/** Cases one bulk action may change. */
export const MAX_BULK = 500;
const IDS_FILE = '.test-case-ids.yaml';
const ID_RE = /^TC-[A-Z0-9]+-[A-Z0-9]+-[0-9]{3,}$/;
const PREFIX_RE = /^(TC-[A-Z0-9]+-[A-Z0-9]+)-([0-9]{3,})$/;

export class CaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaseError';
  }
}

export interface CaseSummary {
  id: string;
  title: string;
  module: string;
  priority: TestCase['priority'];
  status: CaseStatus;
  platforms: TestCase['platforms'];
  role: string | null;
  tags: string[];
  requirementRefs: string[];
  releaseRefs: string[];
  needsHuman: boolean;
  /** sha256 of the file: quoted back by a status change. */
  hash: string;
}

export type CaseResult = { ok: true; hash: string } | { ok: false; conflict: true } | { ok: false; conflict: false; error: string };

type Required5 = 'title' | 'module' | 'platforms' | 'steps' | 'priority';
/** Fields the QA edits; the rest (id, status, scriptRefs, history) belongs to the app. */
const REQUIRED = new Set<string>(['title', 'module', 'platforms', 'steps', 'priority'] satisfies Required5[]);
export const EDITABLE = ['title', 'module', 'platforms', 'role', 'preconditions', 'testData', 'steps', 'priority', 'tags', 'requirementRefs', 'releaseRefs', 'bugRefs', 'needsHuman'] as const;
/** A new case: the required fields, any of the others; id, status and history are set by create. */
export type UpdateResult = { ok: true; hash: string; status: CaseStatus } | { ok: false; conflict: true } | { ok: false; conflict: false; error: string };

export type NewCase = Pick<TestCase, Required5> & Partial<Omit<TestCase, Required5 | 'schemaVersion' | 'id' | 'status' | 'history'>>;

/** Upper-case letters and digits of a name, accents removed, at most `max` characters. */
export function codeOf(text: string, max: number): string {
  // NFKD splits accented letters; the marks are then dropped with every other non-letter.
  return text
    .normalize('NFKD')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, max);
}

/** Id prefix TC-<APP>-<MODULE> for a project slug and a module name. */
export function idPrefix(slug: string, module: string): string {
  return `TC-${codeOf(slug, 10) || 'APP'}-${codeOf(module, 12) || 'GEN'}`;
}

/** The input without empty optional fields (no `tags: []` or `needsHuman: false` noise in new files). */
function compact(input: NewCase): NewCase {
  return Object.fromEntries(Object.entries(input).filter(([k, v]) => REQUIRED.has(k) || !(v === undefined || v === false || (Array.isArray(v) && v.length === 0)))) as NewCase;
}

/** Editable fields whose value differs (an empty optional field equals a missing one). */
export function changedFields(before: Partial<TestCase>, next: Partial<NewCase>): (typeof EDITABLE)[number][] {
  const isEmpty = (key: string, v: unknown) => !REQUIRED.has(key) && (v === undefined || (Array.isArray(v) && v.length === 0) || (key === 'needsHuman' && v === false));
  return EDITABLE.filter((key) => !(isEmpty(key, next[key]) && isEmpty(key, before[key])) && JSON.stringify(next[key]) !== JSON.stringify(before[key]));
}

const summary = (t: TestCase, hash: string): CaseSummary => ({
  id: t.id,
  title: t.title,
  module: t.module,
  priority: t.priority,
  status: t.status,
  platforms: t.platforms,
  role: t.role ?? null,
  tags: t.tags ?? [],
  requirementRefs: t.requirementRefs ?? [],
  releaseRefs: t.releaseRefs ?? [],
  needsHuman: t.needsHuman ?? false,
  hash,
});

export class TestCaseStore {
  constructor(
    private readonly store: () => FileStore,
    private readonly queue: ProjectQueue,
    private readonly approvals: Pick<ApprovalService, 'apply'>,
    private readonly onChanged: (slug: string) => void = () => undefined,
    private readonly o: { now?: () => Date; newApprovalId?: () => string } = {},
  ) {}

  /** Every valid case (by id) and the files that could not be used. */
  async list(slug: string): Promise<{ cases: CaseSummary[]; problems: { file: string; error: string }[] }> {
    const store = this.store();
    const dir = store.projectPath(slug, 'test-cases');
    const names = (await store.listFiles(dir)).filter((f) => f.endsWith('.yaml')).sort();
    const cases: CaseSummary[] = [];
    const problems: { file: string; error: string }[] = [];
    if (names.length > MAX_CASES) problems.push({ file: 'test-cases/', error: `${names.length - MAX_CASES} case file(s) over the limit of ${MAX_CASES} are not listed` });
    for (const f of names.slice(0, MAX_CASES)) {
      try {
        const text = await store.readText(`${dir}/${f}`);
        const t = await store.readData('testCase', `${dir}/${f}`);
        if (`${t.id}.yaml` !== f) throw new Error(`id "${t.id}" does not match the file name`);
        cases.push(summary(t, hashText(text)));
      } catch (e) {
        // DataFileError's message starts with the path, which `file` already gives.
        problems.push({ file: `test-cases/${f}`, error: e instanceof DataFileError ? e.errors.map((x) => `${x.path} ${x.message}`).join('; ') : (e as Error).message });
      }
    }
    return { cases, problems }; // file names are sorted and every listed id equals its file name
  }

  /** One case, its text and the hash a later change quotes back. */
  async get(slug: string, id: string): Promise<{ testCase: TestCase; text: string; hash: string }> {
    const store = this.store();
    const rel = this.path(store, slug, id);
    const text = await store.readText(rel).catch((e: NodeJS.ErrnoException) => {
      throw new CaseError(e.code === 'ENOENT' ? `No test case ${id}.` : `${id} cannot be read (${e.message}).`);
    });
    const testCase = await store.readData('testCase', rel).catch((e: Error) => {
      throw new CaseError(`${id} is not a valid test case: ${e.message}`);
    });
    return { testCase, text, hash: hashText(text) };
  }

  /** Creates a draft case with the next free id for its module. */
  create(slug: string, input: NewCase, by: string, source?: string): Promise<{ id: string; hash: string }> {
    return this.queue.run(slug, async () => {
      const store = this.store();
      const fit = await this.projectProblems(slug, input);
      if (fit.length) throw new CaseError(fit.join('; '));
      const prefix = idPrefix(slug, input.module);
      const idsRel = store.projectPath(slug, IDS_FILE);
      const ids = await this.readIds(store, idsRel);
      let last = ids[prefix] ?? 0;
      for (const f of await store.listFiles(store.projectPath(slug, 'test-cases'))) {
        const m = PREFIX_RE.exec(f.replace(/\.yaml$/, ''));
        if (m?.[1] === prefix) last = Math.max(last, Number(m[2]));
      }
      const id = `${prefix}-${String(last + 1).padStart(3, '0')}`;
      const tc = { schemaVersion: 1, id, ...compact(input), status: 'draft', history: [{ at: this.now(), by, change: `created as draft${source ? ` (${source})` : ''}` }] };
      const rel = this.path(store, slug, id);
      const text = stringify(tc, { lineWidth: 0 });
      const problems = validateText(rel, text);
      if (problems.length) throw new CaseError(`The test case is not valid: ${problems.join('; ')}`);
      // The number is recorded first: a crash after this point skips a number, never reuses one.
      await store.writeAtomic(idsRel, stringify({ ...ids, [prefix]: last + 1 }, { lineWidth: 0 }));
      await store.writeAtomic(rel, text);
      this.onChanged(slug);
      return { id, hash: hashText(text) };
    });
  }

  /**
   * Saves the QA's edit of a case (F2-04b, FRS §3.6) if the file still has `expectedHash`. Only the
   * editable fields change; id, status (except below), script refs and history are the app's. Editing an
   * approved, automated or stale case returns it to draft (it must be approved again); a retired case is
   * restored first. A history entry names the changed fields. Unchanged input writes nothing.
   */
  update(slug: string, req: { id: string; expectedHash: string; fields: NewCase; by: string; source?: string }): Promise<UpdateResult> {
    if (!ID_RE.test(req.id)) return Promise.resolve({ ok: false, conflict: false, error: 'Invalid test case id.' });
    const by = req.by.trim();
    if (!by) return Promise.resolve({ ok: false, conflict: false, error: 'Set your name in Settings (QA identity) first.' });
    return this.queue.run(slug, async (): Promise<UpdateResult> => {
      const store = this.store();
      const rel = this.path(store, slug, req.id);
      const text = await store.readText(rel).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
      if (text === null) return { ok: false, conflict: false, error: `No test case ${req.id}.` };
      if (hashText(text) !== req.expectedHash) return { ok: false, conflict: true };
      const doc = parseDocument(text, { uniqueKeys: true });
      const current = doc.toJS() as TestCase;
      if (current.status === 'retired') return { ok: false, conflict: false, error: 'A retired case cannot be edited. Restore it as a draft first.' };
      const fit = await this.projectProblems(slug, req.fields);
      if (fit.length) return { ok: false, conflict: false, error: fit.join('; ') };
      const changed = changedFields(current, req.fields);
      for (const key of changed) {
        const next = req.fields[key];
        // Only optional fields are removed when empty; required ones go to the schema check as given.
        const empty = !REQUIRED.has(key) && (next === undefined || (Array.isArray(next) && next.length === 0) || (key === 'needsHuman' && next === false));
        if (empty) doc.delete(key);
        else doc.set(key, doc.createNode(next));
      }
      if (changed.length === 0) return { ok: true, hash: req.expectedHash, status: current.status };
      const reopen = current.status !== 'draft';
      if (reopen) doc.set('status', 'draft');
      const entry = { at: this.now(), by, change: `edited ${changed.join(', ')}${reopen ? `; status ${current.status} -> draft` : ''}${req.source ? ` (${req.source})` : ''}` };
      const history = doc.get('history');
      if (isSeq(history)) history.add(doc.createNode(entry));
      else doc.set('history', [entry]);
      const next = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
      const problems = validateText(rel, next);
      if (problems.length) return { ok: false, conflict: false, error: `The test case is not valid: ${problems.join('; ')}` };
      await store.writeAtomic(rel, next);
      this.onChanged(slug);
      return { ok: true, hash: hashText(next), status: reopen ? 'draft' : current.status };
    });
  }

  /**
   * Moves a case to another status if it still has `expectedHash` (the version the QA saw).
   * Approval is a journaled approval decision; everything else is a queued write.
   */
  async transition(slug: string, req: { id: string; to: CaseStatus; expectedHash: string; by: string; note?: string; actor?: Actor }): Promise<CaseResult> {
    const actor = req.actor ?? 'user';
    if (!ID_RE.test(req.id)) return { ok: false, conflict: false, error: 'Invalid test case id.' };
    if (actor === 'user' && SYSTEM_ONLY.has(req.to)) return { ok: false, conflict: false, error: `Only the app sets a case to ${req.to}.` };
    const by = req.by.trim();
    if (!by) return { ok: false, conflict: false, error: 'Set your name in Settings (QA identity) first.' };
    const note = req.note?.trim() ?? '';
    const store = this.store();
    const rel = this.path(store, slug, req.id);
    const projectRel = `test-cases/${req.id}.yaml`;

    /** The new text, from the file as it is now; throws ConflictError or CaseError. */
    const build = async (): Promise<string> => {
      const text = await store.readText(rel).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') throw new CaseError(`No test case ${req.id}.`);
        throw e;
      });
      const actual = hashText(text);
      if (actual !== req.expectedHash) throw new ConflictError(projectRel, req.expectedHash, actual);
      const doc = parseDocument(text, { uniqueKeys: true });
      const from = doc.get('status') as CaseStatus;
      if (!TRANSITIONS[from]?.includes(req.to)) throw new CaseError(`A ${from} case cannot become ${req.to}.`);
      doc.set('status', req.to);
      const entry = { at: this.now(), by, change: `status ${from} -> ${req.to}${note ? `: ${note}` : ''}` };
      const history = doc.get('history');
      if (isSeq(history)) history.add(doc.createNode(entry));
      else doc.set('history', [entry]);
      const next = doc.toString({ lineWidth: 0, flowCollectionPadding: false }); // keeps `[web]` as written
      const problems = validateText(rel, next);
      if (problems.length) throw new CaseError(`${req.id} would not be valid: ${problems.join('; ')}`);
      return next;
    };

    if (req.to === 'approved' && actor === 'user') {
      try {
        const r = await this.approvals.apply(slug, {
          approvalId: this.o.newApprovalId?.() ?? randomUUID(),
          itemType: 'test-case',
          itemId: req.id,
          contentHash: req.expectedHash,
          decision: 'approved',
          by,
          ...(note ? { note } : {}),
          files: async () => [{ to: projectRel, text: await build(), expectedHash: req.expectedHash }],
        });
        if (r.ok) return { ok: true, hash: hashText(await store.readText(rel)) };
        if ('conflict' in r) return { ok: false, conflict: true };
        return { ok: false, conflict: false, error: r.errors.join('; ') };
      } catch (e) {
        if (e instanceof CaseError) return { ok: false, conflict: false, error: e.message };
        throw e;
      }
    }

    return this.queue.run(slug, async (): Promise<CaseResult> => {
      let next: string;
      try {
        next = await build();
      } catch (e) {
        if (e instanceof ConflictError) return { ok: false, conflict: true };
        if (e instanceof CaseError) return { ok: false, conflict: false, error: e.message };
        throw e;
      }
      await store.writeAtomic(rel, next);
      this.onChanged(slug);
      return { ok: true, hash: hashText(next) };
    });
  }

  /**
   * Bulk approve or reject (F2-04c, FRS FR-06 US-TD-02 AC4). Each case goes through `transition`
   * on its own, so every approval is its own journal entry (design §3.4) and each case keeps its own
   * hash check: one changed case does not stop the others. Reject = retire with the note
   * [inferred: the lifecycle has no "rejected" status; retiring keeps the id and the history].
   */
  async bulk(slug: string, req: { to: 'approved' | 'retired'; items: { id: string; expectedHash: string }[]; by: string; note?: string }): Promise<{ id: string; result: CaseResult }[]> {
    if (req.items.length > MAX_BULK) throw new CaseError(`At most ${MAX_BULK} cases at a time.`);
    if (new Set(req.items.map((i) => i.id)).size !== req.items.length) throw new CaseError('A case is listed twice.');
    const out: { id: string; result: CaseResult }[] = [];
    for (const item of req.items) {
      out.push({ id: item.id, result: await this.transition(slug, { id: item.id, to: req.to, expectedHash: item.expectedHash, by: req.by, ...(req.note !== undefined ? { note: req.note } : {}) }) });
    }
    return out;
  }

  // ---------- helpers ----------

  private path(store: FileStore, slug: string, id: string): string {
    if (!ID_RE.test(id)) throw new CaseError('Invalid test case id.');
    return store.projectPath(slug, 'test-cases', `${id}.yaml`);
  }

  /** The id record; a damaged one is rebuilt from the case files (the numbers there are still above). */
  private async readIds(store: FileStore, rel: string): Promise<Record<string, number>> {
    if ((await currentHash(store, rel)) === null) return {};
    try {
      // Not a mapping (null, a list, a scalar): only well-formed TC-<APP>-<MODULE> keys are kept, or the parse fails.
      const v = parseDocument(await store.readText(rel), { uniqueKeys: true }).toJS() as Record<string, unknown>;
      return Object.fromEntries(Object.entries(v).filter(([k, n]) => /^TC-[A-Z0-9]+-[A-Z0-9]+$/.test(k) && Number.isSafeInteger(n) && (n as number) >= 0)) as Record<string, number>;
    } catch {
      return {};
    }
  }

  /** Platforms must be the project's; a role must be one of its web roles when it lists any. */
  async projectProblems(slug: string, c: Pick<NewCase, 'platforms' | 'role'>): Promise<string[]> {
    const store = this.store();
    const app = await store.readData('app', store.projectPath(slug, 'app.yaml')).catch(() => {
      throw new CaseError(`No project "${slug}".`);
    });
    const problems: string[] = [];
    const other = c.platforms.filter((p) => !app.platforms.includes(p));
    if (other.length) problems.push(`This project does not test on ${other.join(', ')}.`);
    const roles = app.web?.roles ?? [];
    if (c.role !== undefined && roles.length && !roles.includes(c.role)) problems.push(`"${c.role}" is not a role of this project (${roles.join(', ')}).`);
    return problems;
  }

  private now(): string {
    return (this.o.now?.() ?? new Date()).toISOString();
  }
}
