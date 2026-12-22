// Sheet reader (F1-03, FRS FR-02 US-DI-02): tabs and rows of a .xlsx or .csv file, header-row detection
// and the header signature that keys a saved column mapping. Pure (bytes in, data out), no dependency.
// - .xlsx: ZipReader with per-part size caps; workbook -> sheet parts through the package relationships;
//   shared strings, inline strings, booleans, numbers, cached formula results. Only the text needed is
//   read; XML is scanned with linear, non-nested patterns (no entity expansion: OOXML has no DTD).
// - .csv: RFC 4180 (quotes, doubled quotes, CR/LF inside quotes), UTF-8 with or without BOM, UTF-16 with
//   BOM, otherwise Windows-1252; the delimiter is the most frequent of , ; TAB in the first 10 lines.
import { createHash } from 'node:crypto';
import { headerCells, normalizeHeader } from '../../../shared/sheetFields';

export { headerCells };
import { ZipError, ZipReader } from './zip';

export class SheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetError';
  }
}

export interface Tab {
  name: string;
  hidden: boolean;
  rows: string[][];
}

export interface ReadOptions {
  /** Rows read per tab (from the top). */
  maxRows: number;
  /** Columns kept per row. */
  maxCols?: number;
  /** Largest unpacked size of one package part. */
  maxPartBytes?: number;
}

const PART_CAP = 64 * 1024 * 1024;

export function readSheet(ext: string, bytes: Buffer, o: ReadOptions): Tab[] {
  if (ext === 'csv') return [{ name: 'CSV', hidden: false, rows: parseCsv(decodeText(bytes), o.maxRows).map((r) => r.slice(0, o.maxCols ?? 200)) }];
  if (ext === 'xlsx') {
    try {
      return readXlsx(bytes, o);
    } catch (e) {
      if (e instanceof ZipError) throw new SheetError(`The .xlsx file cannot be read: ${e.message}`);
      throw e;
    }
  }
  throw new SheetError(`.${ext} is not a sheet format.`);
}

// ---------- text helpers ----------

export function decodeText(bytes: Buffer): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return decodeWindows1252(bytes);
  }
}

// Bytes 0x80-0x9F of Windows-1252 (curly quotes, dashes, euro...). Node's own 'windows-1252' decoder
// treats them as Latin-1 control characters, which loses exactly what Excel's CSV export writes.
const CP1252_HIGH = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

function decodeWindows1252(bytes: Buffer): string {
  let out = '';
  for (const b of bytes) out += b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : String.fromCharCode(b);
  return out;
}

export function parseCsv(text: string, maxRows: number): string[][] {
  // Delimiter: the most frequent of , ; TAB in the first 10 lines (a title line above the header has none).
  const head = text.split(/\r\n|\r|\n/, 10).join('\n');
  const count = (ch: string) => head.split(ch).length - 1;
  const delim = [',', ';', '\t'].reduce((best, d) => (count(d) > count(best) ? d : best), ',');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (rows.length >= maxRows) return rows;
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.slice(0, maxRows);
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** XML text -> string: the five predefined entities, numeric references, and OOXML _xHHHH_ escapes. */
export function unescapeXml(s: string): string {
  return s
    .replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (_m, e: string) => {
      if (e[0] !== '#') return ENTITIES[e] ?? '';
      const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
}

const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}="([^"]*)"`).exec(tag);
  return m?.[1] === undefined ? undefined : unescapeXml(m[1]);
};

/** Text of every <t> element in a fragment, phonetic runs (<rPh>) removed. */
function texts(fragment: string): string {
  const clean = fragment.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '');
  let out = '';
  for (const m of clean.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)) out += unescapeXml(m[1] ?? '');
  return out;
}

// ---------- xlsx ----------

function resolveTarget(baseDir: string, target: string): string {
  const raw = target.startsWith('/') ? target.slice(1) : `${baseDir}${target}`;
  const parts: string[] = [];
  for (const p of raw.split('/')) {
    if (p === '..') parts.pop();
    else if (p !== '.' && p !== '') parts.push(p);
  }
  return parts.join('/');
}

function relationships(zip: ZipReader, relsPath: string, baseDir: string, cap: number): { id: string; type: string; target: string }[] {
  if (!zip.has(relsPath)) return [];
  const xml = zip.read(relsPath, cap).toString('utf8');
  const out = [];
  for (const m of xml.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?>/g)) {
    const tag = m[1] ?? '';
    const id = attr(tag, 'Id');
    const type = attr(tag, 'Type');
    const target = attr(tag, 'Target');
    if (id && type && target && attr(tag, 'TargetMode') !== 'External') out.push({ id, type, target: resolveTarget(baseDir, target) });
  }
  return out;
}

function readXlsx(bytes: Buffer, o: ReadOptions): Tab[] {
  const cap = o.maxPartBytes ?? PART_CAP;
  const zip = new ZipReader(bytes);
  const root = relationships(zip, '_rels/.rels', '', cap).find((r) => r.type.endsWith('/officeDocument'));
  const wbPath = root?.target ?? 'xl/workbook.xml';
  if (!zip.has(wbPath)) throw new SheetError('The .xlsx file has no workbook (it may be damaged or not an Excel workbook).');
  const wbDir = wbPath.includes('/') ? wbPath.slice(0, wbPath.lastIndexOf('/') + 1) : '';
  const rels = relationships(zip, `${wbDir}_rels/${wbPath.slice(wbDir.length)}.rels`, wbDir, cap);
  const relById = new Map(rels.map((r) => [r.id, r]));

  const sstRel = rels.find((r) => r.type.endsWith('/sharedStrings'));
  const shared: string[] = [];
  if (sstRel && zip.has(sstRel.target)) {
    const sst = zip.read(sstRel.target, cap).toString('utf8');
    for (const m of sst.matchAll(/<(?:\w+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)) shared.push(texts(m[1] ?? ''));
  }

  const wb = zip.read(wbPath, cap).toString('utf8');
  const tabs: Tab[] = [];
  for (const m of wb.matchAll(/<(?:\w+:)?sheet\b([^>]*)\/?>/g)) {
    const tag = m[1] ?? '';
    const name = attr(tag, 'name') ?? `Sheet${tabs.length + 1}`;
    const rid = /\s[\w.-]+:id="([^"]*)"/.exec(tag)?.[1];
    const rel = rid ? relById.get(rid) : undefined;
    if (!rel || !rel.type.endsWith('/worksheet') || !zip.has(rel.target)) continue; // chart sheets, missing parts
    const state = attr(tag, 'state');
    tabs.push({ name, hidden: state === 'hidden' || state === 'veryHidden', rows: readWorksheet(zip.read(rel.target, cap).toString('utf8'), shared, o) });
  }
  if (tabs.length === 0) throw new SheetError('The .xlsx file has no worksheets.');
  return tabs;
}

/** Column index (0-based) from a cell reference such as "AB12". */
export function columnIndex(ref: string): number {
  const letters = /^[A-Za-z]{1,3}/.exec(ref)?.[0];
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function readWorksheet(xml: string, shared: string[], o: ReadOptions): string[][] {
  const maxCols = o.maxCols ?? 200;
  const rows: string[][] = [];
  const dataStart = xml.search(/<(?:\w+:)?sheetData\b/);
  if (dataStart < 0) return rows;
  const rowRe = /<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g;
  rowRe.lastIndex = dataStart;
  let next = 1;
  for (let m = rowRe.exec(xml); m; m = rowRe.exec(xml)) {
    const r = Number(attr(m[1] ?? '', 'r') ?? next);
    if (!Number.isInteger(r) || r < 1) break;
    // Empty rows in between are kept, so row numbers match what the QA sees in Excel.
    while (rows.length < r - 1 && rows.length < o.maxRows) rows.push([]);
    if (rows.length >= o.maxRows) break;
    const cells: string[] = [];
    let col = 0;
    for (const c of (m[2] ?? '').matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const tag = c[1] ?? '';
      const ref = attr(tag, 'r');
      const idx = ref ? columnIndex(ref) : col;
      col = (idx < 0 ? col : idx) + 1;
      if (idx < 0 || idx >= maxCols) continue;
      const body = c[2] ?? '';
      const type = attr(tag, 't') ?? 'n';
      const v = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body)?.[1];
      let value: string;
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = texts(body);
      else if (type === 'b') value = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
      else value = v === undefined ? '' : unescapeXml(v);
      while (cells.length < idx) cells.push('');
      cells[idx] = value;
    }
    rows.push(cells);
    next = r + 1;
  }
  return rows;
}

// ---------- header detection and signature ----------

const isNumberLike = (s: string) => /^[-+]?\d+([.,]\d+)?%?$/.test(s.trim());

/**
 * Index of the header row among the first 10 rows: the first row with at least two non-empty cells,
 * no number-like cell, and at least half as many filled cells as the fullest of those rows.
 */
export function detectHeaderRow(rows: string[][]): number {
  const top = rows.slice(0, 10);
  const filled = top.map((r) => r.filter((c) => c.trim() !== '').length);
  const most = Math.max(0, ...filled);
  for (let i = 0; i < top.length; i++) {
    const cells = (top[i] ?? []).filter((c) => c.trim() !== '');
    if (cells.length >= 2 && cells.length >= most / 2 && !cells.some(isNumberLike)) return i;
  }
  return 0;
}

/** SHA-256 of the normalised header row: the key of a saved mapping (FR-02 US-DI-02 AC2). */
export function headerSignature(row: readonly string[]): string {
  return createHash('sha256').update(headerCells(row).map(normalizeHeader).join('\u001f'), 'utf8').digest('hex');
}
