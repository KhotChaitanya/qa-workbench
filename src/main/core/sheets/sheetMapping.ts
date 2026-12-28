// Sheet column mapping (F1-03, FRS FR-02 US-DI-02): show the detected header row of each tab, suggest a
// mapping, save it in columns.yaml keyed by the header signature, and reuse it for any later sheet
// (any tab) with the same header (AC2). Required fields that are not mapped are listed (AC3).
// - The sheet is found through its manifest entry; the recorded path must stay inside the sheet
//   folder of that project (a hand-edited manifest cannot point the reader anywhere else).
// - Mappings are saved on the per-project queue; a damaged columns.yaml is reported, never overwritten.
import path from 'node:path';
import { DataFileError, type FileStore } from '../fileStore';
import type { ProjectQueue } from '../approvals/projectQueue';
import type { DataOf } from '../schemas';
import { missingRequired, normalizeHeader, SHEET_FIELDS, suggestMapping, type SheetKind } from '../../../shared/sheetFields';
import { detectHeaderRow, headerCells, headerSignature, readSheet, SheetError } from './sheetReader';

export type SheetDocType = 'test-case-sheet' | 'bug-sheet';
const KIND: Record<SheetDocType, { kind: SheetKind; dir: string }> = {
  'test-case-sheet': { kind: 'test-cases', dir: 'sheets/test-cases' },
  'bug-sheet': { kind: 'bugs', dir: 'sheets/bugs' },
};

/** Rows shown in the preview and searched for a header. */
export const PREVIEW_ROWS = 30;
const MAX_CELL = 200;

export interface TabView {
  name: string;
  hidden: boolean;
  /** First rows, cells cut to 200 characters. */
  rows: string[][];
  /** Header row in use: one whose header has a saved mapping, else the detected one. */
  headerRow: number;
  headers: string[];
  /** The saved mapping for this header, or null (then `suggested` is the proposal). */
  saved: Record<string, string> | null;
  suggested: Record<string, string>;
  /** Required fields not mapped (AC3), for the saved mapping or else the suggestion. */
  missing: string[];
  /** Rows (index) among the first 10 whose header already has a saved mapping. */
  knownRows: number[];
}

export class MappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MappingError';
  }
}

type Mapping = DataOf<'columns'>['mappings'][number];

/** A saved mapping with each header replaced by the matching header text of this row. */
function asWritten(columns: Record<string, string>, headers: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, header] of Object.entries(columns)) out[field] = headers.find((h) => normalizeHeader(h) === normalizeHeader(header)) ?? header;
  return out;
}

export class SheetMapping {
  constructor(
    private readonly store: () => FileStore,
    private readonly queue: ProjectQueue,
    private readonly onChanged: (slug: string) => void = () => undefined,
  ) {}

  /** Tabs of an uploaded sheet with header, saved or suggested mapping and missing required fields. */
  async inspect(slug: string, docType: SheetDocType, id: string): Promise<{ kind: SheetKind; tabs: TabView[] }> {
    const { kind } = KIND[docType];
    const store = this.store();
    const tabs = await this.read(store, slug, docType, id);
    const mappings = await this.mappings(store, slug, docType);
    const bySig = new Map(mappings.filter((m) => m.sheetType === kind).map((m) => [m.headerSignature, m.columns]));
    return {
      kind,
      tabs: tabs.map((t) => {
        const knownRows = t.rows.slice(0, 10).flatMap((r, i) => (bySig.has(headerSignature(r)) ? [i] : []));
        const headerRow = knownRows[0] ?? detectHeaderRow(t.rows);
        const headers = headerCells(t.rows[headerRow] ?? []);
        const stored = bySig.get(headerSignature(t.rows[headerRow] ?? []));
        // Same signature = same headers up to case and spacing: name them as this sheet writes them.
        const saved = stored ? asWritten(stored, headers) : null;
        const suggested = suggestMapping(kind, headers);
        return {
          name: t.name,
          hidden: t.hidden,
          rows: t.rows.map((r) => r.map((c) => (c.length > MAX_CELL ? `${c.slice(0, MAX_CELL)}…` : c))),
          headerRow,
          headers,
          saved,
          suggested,
          missing: missingRequired(kind, saved ?? suggested, headers),
          knownRows,
        };
      }),
    };
  }

  /**
   * Saves the mapping of one tab's header row. The header is read again from the file, every mapped
   * header must be in it, and a mapping with the same signature is replaced. Returns what is still missing.
   */
  async save(slug: string, docType: SheetDocType, id: string, tab: string, headerRow: number, columns: Record<string, string>): Promise<{ missing: string[] }> {
    const { kind, dir } = KIND[docType];
    const fields = new Set(SHEET_FIELDS[kind].map((f) => f.name));
    if (!Number.isInteger(headerRow) || headerRow < 0 || headerRow >= 10) throw new MappingError('The header must be one of the first 10 rows.');
    return this.queue.run(slug, async () => {
      const store = this.store();
      const tabs = await this.read(store, slug, docType, id);
      const t = tabs.find((x) => x.name === tab);
      if (!t) throw new MappingError(`No tab "${tab}" in this sheet.`);
      const row = t.rows[headerRow] ?? [];
      const headers = headerCells(row);
      if (headers.filter((h) => h !== '').length === 0) throw new MappingError(`Row ${headerRow + 1} of "${tab}" is empty.`);
      const clean: Record<string, string> = {};
      const used = new Set<string>();
      for (const [field, header] of Object.entries(columns)) {
        if (!fields.has(field)) throw new MappingError(`"${field}" is not a ${kind === 'bugs' ? 'bug' : 'test-case'} field.`);
        if (!header) continue;
        if (!headers.includes(header)) throw new MappingError(`"${header}" is not a column of row ${headerRow + 1}.`);
        if (header.length > MAX_CELL) throw new MappingError(`The column header "${header.slice(0, 40)}…" is longer than ${MAX_CELL} characters; shorten it in the sheet.`);
        if (used.has(header)) throw new MappingError(`"${header}" is mapped to more than one field.`);
        used.add(header);
        clean[field] = header;
      }
      if (Object.keys(clean).length === 0) throw new MappingError('Map at least one column.');
      const sig = headerSignature(row);
      const mappings = await this.mappings(store, slug, docType);
      const next: Mapping[] = [...mappings.filter((m) => !(m.headerSignature === sig && m.sheetType === kind)), { headerSignature: sig, sheetType: kind, columns: clean }];
      await store.writeData('columns', store.projectPath(slug, ...dir.split('/'), 'columns.yaml'), { schemaVersion: 1, mappings: next });
      this.onChanged(slug);
      return { missing: missingRequired(kind, clean, headers) };
    });
  }

  /**
   * The data rows of one tab under its saved mapping (F2-05a import). The header row is the first of
   * the first 10 rows whose header has a saved mapping of this sheet type; every required field must be
   * mapped to a column of it. Rows are numbered as in Excel; at most `maxData` data rows (then `more`).
   */
  async mappedRows(slug: string, docType: SheetDocType, id: string, tab: string, maxData: number): Promise<{ kind: SheetKind; headerRow: number; columns: Record<string, string>; headers: string[]; rows: { row: number; cells: Record<string, string> }[]; more: boolean }> {
    const { kind } = KIND[docType];
    const store = this.store();
    const tabs = await this.read(store, slug, docType, id, 10 + maxData + 1);
    const t = tabs.find((x) => x.name === tab);
    if (!t) throw new MappingError(`No tab "${tab}" in this sheet.`);
    const mappings = await this.mappings(store, slug, docType);
    const bySig = new Map(mappings.filter((m) => m.sheetType === kind).map((m) => [m.headerSignature, m.columns]));
    const headerRow = t.rows.slice(0, 10).findIndex((r) => bySig.has(headerSignature(r)));
    if (headerRow < 0) throw new MappingError(`Save the column mapping of "${tab}" first (Columns… on the sheet).`);
    const raw = t.rows[headerRow] ?? [];
    const headers = headerCells(raw);
    const columns = asWritten(bySig.get(headerSignature(raw)) ?? {}, headers);
    const missing = missingRequired(kind, columns, headers);
    if (missing.length) throw new MappingError(`Map ${missing.join(', ')} in the column mapping of "${tab}" first.`);
    const at = Object.fromEntries(Object.entries(columns).map(([f, h]) => [f, headers.indexOf(h)]));
    const all = t.rows.slice(headerRow + 1).map((cells, i) => ({ row: headerRow + i + 2, cells: Object.fromEntries(Object.entries(at).map(([f, c]) => [f, (cells[c] ?? '').trim()])) }));
    let end = all.length;
    while (end > 0 && Object.values(all[end - 1]?.cells ?? {}).every((v) => v === '')) end--;
    const data = all.slice(0, end);
    return { kind, headerRow, columns, headers, rows: data.slice(0, maxData), more: data.length > maxData };
  }

  private async read(store: FileStore, slug: string, docType: SheetDocType, id: string, maxRows = PREVIEW_ROWS) {
    const { dir } = KIND[docType];
    let manifest: DataOf<'docManifest'>;
    try {
      manifest = await store.readData('docManifest', store.projectPath(slug, ...dir.split('/'), 'manifest.yaml'));
    } catch (e) {
      throw new MappingError((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'No sheets uploaded yet.' : `The sheet manifest cannot be used: ${(e as Error).message}`);
    }
    const entry = manifest.entries.find((e) => e.id === id);
    if (!entry) throw new MappingError(`No sheet "${id}".`);
    const file = entry.files[0] ?? '';
    // The recorded path must lie in this sheet type's folder (relPath already forbids "..").
    if (!file.startsWith(`${dir}/`) || file.split('/').some((p) => p === '..' || p === '')) throw new MappingError(`The manifest entry "${id}" names a file outside ${dir}/.`);
    const ext = path.extname(file).slice(1).toLowerCase();
    let bytes: Buffer;
    try {
      bytes = await store.readBytes(store.projectPath(slug, ...file.split('/')));
    } catch (e) {
      throw new MappingError((e as NodeJS.ErrnoException).code === 'ENOENT' ? `The file of "${id}" is missing.` : `The file of "${id}" cannot be read: ${(e as Error).message}`);
    }
    try {
      return readSheet(ext, bytes, { maxRows });
    } catch (e) {
      if (e instanceof SheetError) throw new MappingError(e.message);
      throw e;
    }
  }

  private async mappings(store: FileStore, slug: string, docType: SheetDocType): Promise<Mapping[]> {
    const rel = store.projectPath(slug, ...KIND[docType].dir.split('/'), 'columns.yaml');
    try {
      return (await store.readData('columns', rel)).mappings;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new MappingError(`${rel} cannot be used (${e instanceof DataFileError ? e.message : (e as Error).message}). Fix or restore it first; nothing was changed.`);
    }
  }
}
