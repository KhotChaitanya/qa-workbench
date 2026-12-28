// Test-case import from a mapped sheet (F2-05a, FRS FR-06 US-TD-02 AC1, BR-12: Excel is import/export only).
// - The sheet is an uploaded test-case sheet (F1-02) and its tab's header must have a saved column
//   mapping (F1-03). Rows become `draft` cases through TestCaseStore: a new case gets the next free id;
//   a row naming an existing case updates it (and reopens it to draft), never a second copy.
// - Ids: a cell in the app's format (TC-<APP>-<MODULE>-<NNN>) must name an existing case (ids are never
//   reused). Any other id text is the sheet's own id: the case keeps it as the tag `sheet-id:<id>`, and
//   a later import with that id updates the same case. A row without an id updates the one case (not
//   retired) with the same module and title [inferred], so importing a sheet twice adds nothing.
// - Two steps: `preview` computes the plan (create / update / unchanged / error per row) and a hash of
//   it; `apply` recomputes the plan and refuses when that hash changed (sheet, mapping or cases changed
//   in between), then writes row by row; each update also quotes the hash of the case it was planned on.
// - Layout [inferred]: steps and expected results are numbered or one per line in one cell, paired by
//   position; a row without id and title but with steps continues the case above (one step per row).
import { createHash } from 'node:crypto';
import type { FileStore } from '../fileStore';
import { hashText } from '../approvals/projectQueue';
import { validateData } from '../schemas';
import { MappingError, type SheetMapping } from '../sheets/sheetMapping';
import { CaseError, changedFields, EDITABLE, MAX_CASES, type NewCase, type TestCase, type TestCaseStore } from './testCaseStore';

/** Data rows one import may read. */
export const MAX_IMPORT_ROWS = 2000;
export const SHEET_ID_TAG = 'sheet-id:';
const ID_RE = /^TC-[A-Z0-9]+-[A-Z0-9]+-[0-9]{3,}$/;
const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

export interface ImportRequest {
  sheetId: string;
  tab: string;
  /** Platforms of new cases (the sheet has no platform column); updates keep theirs. */
  platforms: TestCase['platforms'];
  /** Module of new cases whose module cell is empty or not mapped. */
  defaultModule: string;
}

export interface PlanRow {
  /** Row number as in Excel (the first row of the case when it spans several). */
  row: number;
  action: 'create' | 'update' | 'unchanged' | 'error';
  id: string | null;
  title: string;
  changes: string[];
  error: string | null;
  warning: string | null;
}

interface Planned extends PlanRow {
  fields: NewCase | null;
  expectedHash: string | null;
}

export interface ImportPlan {
  headerRow: number;
  rows: PlanRow[];
  counts: { create: number; update: number; unchanged: number; error: number };
  /** Quoted back by apply: the plan must still be the same. */
  planHash: string;
}

export type ApplyRow = { row: number; id: string | null; ok: true; action: 'created' | 'updated' | 'unchanged' } | { row: number; id: string | null; ok: false; conflict: boolean; error: string };

// ---------- cell parsing (pure) ----------

const MARK = /^\s*(?:(?:step|s)\s*)?(?:\d{1,3}\s*[.):\]-]|[-*•·▪◦]\s)\s*/i;

/** Items of a multi-line cell. Numbered or bulleted lines start an item and other lines continue it;
 *  without any marker every non-empty line is an item. Markers are removed. */
export function splitItems(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const marked = lines.some((l) => MARK.test(l) && l.replace(MARK, '').trim() !== '');
  if (!marked)
    return lines
      .map((l) => l.trim())
      .filter((l) => l !== '');
  const out: string[] = [];
  for (const l of lines) {
    if (MARK.test(l) && l.replace(MARK, '').trim() !== '') out.push(l.replace(MARK, '').trim());
    else if (l.trim() !== '') {
      if (out.length) out[out.length - 1] = `${out[out.length - 1]}\n${l.trim()}`;
      else out.push(l.trim());
    }
  }
  return out;
}

/** Steps with their expected results: paired by position when the counts match; otherwise the whole
 *  expected text goes to the last step (nothing is guessed or dropped). */
export function pairSteps(steps: string, expected: string): TestCase['steps'] {
  const s = splitItems(steps);
  const e = splitItems(expected);
  if (s.length === 0) return [];
  if (e.length === s.length) return s.map((action, i) => ({ action, expected: e[i] ?? '' }));
  return s.map((action, i) => ({ action, expected: i === s.length - 1 ? e.join('\n') : '' }));
}

const PRIORITY: Record<string, TestCase['priority']> = {
  p1: 'P1', p0: 'P1', '1': 'P1', critical: 'P1', blocker: 'P1', highest: 'P1', urgent: 'P1', showstopper: 'P1',
  p2: 'P2', '2': 'P2', high: 'P2', major: 'P2',
  p3: 'P3', '3': 'P3', medium: 'P3', normal: 'P3', moderate: 'P3',
  p4: 'P4', '4': 'P4', '5': 'P4', p5: 'P4', low: 'P4', lowest: 'P4', minor: 'P4', trivial: 'P4',
};

/** P1–P4 from a sheet's priority text ("High", "2", "P2 - High", "Critical"), or null if unknown. */
export function parsePriority(text: string): TestCase['priority'] | null {
  const t = text.trim().toLowerCase();
  if (PRIORITY[t]) return PRIORITY[t];
  const head = /^(p?\d)\b/.exec(t)?.[1] ?? /^([a-z]+)/.exec(t)?.[1];
  return head ? (PRIORITY[head] ?? null) : null;
}

/** References from a cell: split on commas, semicolons and line breaks; duplicates removed. */
export function splitRefs(text: string): string[] {
  return [...new Set(text.split(/[,;\n\r]+/).map((r) => r.trim()).filter((r) => r !== ''))];
}

/** A role as the case schema writes it: lower case, spaces as dashes. */
export const roleOf = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, '-');

// ---------- plan and apply ----------

type Row = { row: number; cells: Record<string, string> };

export class CaseImport {
  constructor(
    private readonly store: () => FileStore,
    private readonly sheets: Pick<SheetMapping, 'mappedRows'>,
    private readonly cases: Pick<TestCaseStore, 'create' | 'update' | 'projectProblems'>,
  ) {}

  async preview(slug: string, req: ImportRequest): Promise<ImportPlan> {
    const { headerRow, rows } = await this.plan(slug, req);
    return publicPlan(headerRow, rows);
  }

  async apply(slug: string, req: ImportRequest & { planHash: string; by: string }): Promise<ApplyRow[]> {
    const by = req.by.trim();
    if (!by) throw new ImportError('Set your name in Settings (QA identity) first.');
    const { headerRow, rows } = await this.plan(slug, req);
    if (publicPlan(headerRow, rows).planHash !== req.planHash) throw new ImportError('The sheet, its column mapping or the test cases changed since the preview. Preview again.');
    const out: ApplyRow[] = [];
    for (const r of rows) {
      const source = `import of sheet ${req.sheetId}, tab "${req.tab}", row ${r.row}`;
      if (r.action === 'error' || !r.fields) continue;
      if (r.action === 'unchanged') {
        out.push({ row: r.row, id: r.id, ok: true, action: 'unchanged' });
        continue;
      }
      if (r.action === 'create') {
        try {
          const { id } = await this.cases.create(slug, r.fields, by, source);
          out.push({ row: r.row, id, ok: true, action: 'created' });
        } catch (e) {
          if (!(e instanceof CaseError)) throw e;
          out.push({ row: r.row, id: null, ok: false, conflict: false, error: e.message });
        }
        continue;
      }
      const u = await this.cases.update(slug, { id: r.id ?? '', expectedHash: r.expectedHash ?? '', fields: r.fields, by, source });
      out.push(u.ok ? { row: r.row, id: r.id, ok: true, action: 'updated' } : { row: r.row, id: r.id, ok: false, conflict: u.conflict, error: u.conflict ? 'changed since the preview' : u.error });
    }
    return out;
  }

  private async plan(slug: string, req: ImportRequest): Promise<{ headerRow: number; rows: Planned[] }> {
    const defaultModule = req.defaultModule.trim();
    if (!defaultModule) throw new ImportError('Give a module for rows without one.');
    let sheet: Awaited<ReturnType<SheetMapping['mappedRows']>>;
    try {
      sheet = await this.sheets.mappedRows(slug, 'test-case-sheet', req.sheetId, req.tab, MAX_IMPORT_ROWS);
    } catch (e) {
      if (e instanceof MappingError) throw new ImportError(e.message);
      throw e;
    }
    if (sheet.more) throw new ImportError(`"${req.tab}" has more than ${MAX_IMPORT_ROWS} rows. Split the sheet and import the parts.`);
    const fit = await this.cases.projectProblems(slug, { platforms: req.platforms });
    if (fit.length) throw new ImportError(fit.join('; '));
    const existing = await this.existing(slug);
    const byTag = new Map<string, string>();
    for (const [id, c] of existing) for (const t of c.testCase.tags ?? []) if (t.startsWith(SHEET_ID_TAG)) byTag.set(t.slice(SHEET_ID_TAG.length), id);
    // Module + title of the cases that are not retired: how a row without an id finds its case.
    const titleKey = (module: string, title: string) => `${module.trim().toLowerCase()}\u0000${title.trim().toLowerCase()}`;
    const titles = new Map<string, string[]>();
    for (const [id, c] of existing) if (c.testCase.status !== 'retired') titles.set(titleKey(c.testCase.module, c.testCase.title), [...(titles.get(titleKey(c.testCase.module, c.testCase.title)) ?? []), id]);

    // Group rows: a row with steps but no id and no title continues the case above.
    const groups: Row[][] = [];
    const out: Planned[] = [];
    for (const r of sheet.rows) {
      const c = r.cells;
      if (Object.values(c).every((v) => v === '')) continue;
      if (!c['id'] && !c['title'] && (c['steps'] || c['expected']) && groups.length) groups[groups.length - 1]?.push(r);
      else groups.push([r]);
    }

    const seen = new Map<string, number>(); // target key -> first row
    let creates = 0;
    for (const g of groups) {
      const first = g[0] as Row;
      const c = first.cells;
      const p: Planned = { row: first.row, action: 'error', id: null, title: c['title'] ?? '', changes: [], error: null, warning: null, fields: null, expectedHash: null };
      out.push(p);
      const fail = (msg: string) => {
        p.error = msg;
      };
      if (!c['title']) {
        fail('No title.');
        continue;
      }
      const steps = g.flatMap((r) => pairSteps(r.cells['steps'] ?? '', r.cells['expected'] ?? ''));
      if (steps.length === 0) {
        fail('No steps.');
        continue;
      }
      const sheetId = c['id'] ?? '';
      let target: string | null = null;
      if (ID_RE.test(sheetId)) {
        if (existing.damaged.has(sheetId)) {
          fail(`${sheetId} cannot be read; fix it on the Test Design tab first.`);
          continue;
        }
        if (!existing.has(sheetId)) {
          fail(`No test case ${sheetId} in this project (ids are never reused; clear the id to create a new case).`);
          continue;
        }
        target = sheetId;
      } else if (sheetId) {
        if (SHEET_ID_TAG.length + sheetId.length > 200) {
          fail('The id is longer than 190 characters.');
          continue;
        }
        target = byTag.get(sheetId) ?? null;
        if (/^\d+$/.test(sheetId)) p.warning = `"${sheetId}" is a plain number; it matches any earlier import with that number.`;
      } else {
        // No id: the one case (not retired) with this module and title, so importing the sheet again updates it.
        const same = titles.get(titleKey(c['module'] || defaultModule, c['title'])) ?? [];
        if (same.length === 1) {
          target = same[0] ?? null;
          p.warning = 'Matched by module and title (the row has no id).';
        } else if (same.length > 1) p.warning = `${same.length} cases have this module and title (${same.join(', ')}); a new case is created.`;
      }
      const key = target ?? (sheetId ? `sheet:${sheetId}` : `title:${titleKey(c['module'] || defaultModule, c['title'])}`);
      const before = seen.get(key);
      if (before !== undefined) {
        fail(`Row ${before} is the same case.`);
        continue;
      }
      seen.set(key, first.row);
      const priority = c['priority'] ? parsePriority(c['priority']) : null;
      if (c['priority'] && !priority) {
        fail(`Unknown priority "${c['priority']}" (use P1–P4, Critical, High, Medium or Low).`);
        continue;
      }
      const role = c['role'] ? roleOf(c['role']) : undefined;
      if (role !== undefined && !ROLE_RE.test(role)) {
        fail(`"${c['role']}" is not a usable role name (letters, digits, - and _).`);
        continue;
      }
      const mapped = (f: string) => f in sheet.columns;

      if (target) {
        const cur = existing.get(target);
        if (!cur) continue; // listed above
        const t = cur.testCase;
        p.id = target;
        if (t.status === 'retired') {
          fail(`${target} is retired. Restore it as a draft first.`);
          continue;
        }
        const base = Object.fromEntries(EDITABLE.filter((k) => t[k] !== undefined).map((k) => [k, t[k]])) as NewCase;
        const fields: NewCase = { ...base, title: c['title'], steps };
        if (c['module']) fields.module = c['module'];
        if (mapped('role')) {
          if (role === undefined) delete fields.role;
          else fields.role = role;
        }
        if (mapped('preconditions')) fields.preconditions = splitItems(c['preconditions'] ?? '');
        if (priority) fields.priority = priority;
        if (mapped('requirementRefs')) fields.requirementRefs = splitRefs(c['requirementRefs'] ?? '');
        const problem = this.invalid(target, fields, t.status) ?? (await this.cases.projectProblems(slug, fields)).join('; ');
        if (problem) {
          fail(problem);
          continue;
        }
        p.fields = fields;
        p.expectedHash = cur.hash;
        p.changes = changedFields(t, fields);
        p.action = p.changes.length ? 'update' : 'unchanged';
        if (p.action === 'update' && t.status !== 'draft') p.warning = `${p.warning ? `${p.warning} ` : ''}${target} is ${t.status}; the import returns it to draft.`;
        continue;
      }

      const fields: NewCase = {
        title: c['title'],
        module: c['module'] || defaultModule,
        platforms: req.platforms,
        steps,
        priority: priority ?? 'P3',
        ...(role !== undefined ? { role } : {}),
        ...(c['preconditions'] ? { preconditions: splitItems(c['preconditions']) } : {}),
        ...(c['requirementRefs'] ? { requirementRefs: splitRefs(c['requirementRefs']) } : {}),
        ...(sheetId ? { tags: [`${SHEET_ID_TAG}${sheetId}`] } : {}),
      };
      const problem = this.invalid('TC-NEW-CASE-001', fields, 'draft') ?? (await this.cases.projectProblems(slug, fields)).join('; ');
      if (problem) {
        fail(problem);
        continue;
      }
      p.fields = fields;
      p.action = 'create';
      creates++;
    }
    if (existing.size + creates > MAX_CASES) throw new ImportError(`The project would have more than ${MAX_CASES} test cases.`);
    return { headerRow: sheet.headerRow, rows: out };
  }

  /** Schema problems of a case with these fields, or null. */
  private invalid(id: string, fields: NewCase, status: TestCase['status']): string | null {
    const r = validateData('testCase', structuredClone({ schemaVersion: 1, id, ...fields, status }));
    return r.ok ? null : r.errors.map((e) => `${e.path} ${e.message}`).join('; ');
  }

  /** Every readable case by id (damaged files are listed on the Test Design tab, not here). */
  private async existing(slug: string): Promise<Map<string, { testCase: TestCase; hash: string }> & { damaged: Set<string> }> {
    const store = this.store();
    const dir = store.projectPath(slug, 'test-cases');
    const out = Object.assign(new Map<string, { testCase: TestCase; hash: string }>(), { damaged: new Set<string>() });
    for (const f of (await store.listFiles(dir)).filter((x) => x.endsWith('.yaml')).sort()) {
      try {
        const text = await store.readText(`${dir}/${f}`);
        const t = await store.readData('testCase', `${dir}/${f}`);
        if (`${t.id}.yaml` === f) out.set(t.id, { testCase: t, hash: hashText(text) });
      } catch {
        out.damaged.add(f.replace(/\.yaml$/, '')); // never the target of an update
      }
    }
    return out;
  }
}

function publicPlan(headerRow: number, rows: Planned[]): ImportPlan {
  const counts = { create: 0, update: 0, unchanged: 0, error: 0 };
  for (const r of rows) counts[r.action]++;
  const planHash = createHash('sha256')
    .update(JSON.stringify(rows.map((r) => [r.row, r.action, r.id, r.expectedHash, r.fields, r.error])))
    .digest('hex');
  return { headerRow, rows: rows.map((r) => ({ row: r.row, action: r.action, id: r.id, title: r.title, changes: r.changes, error: r.error, warning: r.warning })), counts, planHash };
}
