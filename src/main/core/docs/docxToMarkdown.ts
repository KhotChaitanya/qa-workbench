// DOCX -> Markdown for AI job inputs (F2-01a, design §2.2 step 3): the agent reads Markdown, not Word
// packages. No dependency: the package is opened with the bounded ZipReader (F1-03) and the XML is
// tokenised with one linear pattern into a small element tree (no DTD, no entity expansion).
// What is kept: headings (from the style *names* in styles.xml, which Word keeps in English whatever the
// UI language, e.g. "heading 2"), list items (indented by level), tables (Markdown tables; nested tables
// are flattened into their cell), text boxes (once: the mc:Fallback copy is skipped), tabs and line
// breaks. What is dropped: formatting, images, deleted text of tracked changes, field codes, comments,
// footnotes, headers and footers.
import { ZipReader, ZipError } from '../sheets/zip';
import { unescapeXml } from '../sheets/sheetReader';

export class DocxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocxError';
  }
}

export interface DocxOptions {
  /** Largest unpacked word/document.xml (and styles.xml), in bytes. */
  maxXmlBytes?: number;
  /** Largest Markdown result, in characters. */
  maxChars?: number;
}

interface El {
  name: string; // local name, prefix removed
  attrs: string;
  kids: (El | string)[];
}

const TAG_RE = /<(\/?)(?:[\w.-]+:)?([\w.-]+)((?:\s[^>]*?)?)(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>/g;
const MAX_DEPTH = 200;

/** XML -> element tree. Unbalanced end tags are ignored; elements left open are closed at the end. */
export function parseXml(xml: string): El {
  const root: El = { name: '#root', attrs: '', kids: [] };
  const stack: El[] = [root];
  let last = 0;
  for (const m of xml.matchAll(TAG_RE)) {
    const top = stack[stack.length - 1] as El;
    if (m.index > last) top.kids.push(xml.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[5] !== undefined) {
      top.kids.push(m[5]);
      continue;
    }
    const name = m[2];
    if (!name) continue; // comment or processing instruction
    if (m[1]) {
      const i = stack.findLastIndex((e) => e.name === name);
      if (i > 0) stack.length = i;
      continue;
    }
    const el: El = { name, attrs: m[3] ?? '', kids: [] };
    top.kids.push(el);
    if (!m[4] && stack.length < MAX_DEPTH) stack.push(el);
  }
  return root;
}

const attr = (e: El, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}="([^"]*)"`).exec(e.attrs);
  return m?.[1] === undefined ? undefined : unescapeXml(m[1]);
};
const child = (e: El, name: string): El | undefined => e.kids.find((k): k is El => typeof k !== 'string' && k.name === name);
const children = (e: El, name: string): El[] => e.kids.filter((k): k is El => typeof k !== 'string' && k.name === name);

const EMPTY: El = { name: '', attrs: '', kids: [] };

interface Styles {
  /** styleId -> heading level (1-6; title = 1), from the style names. */
  headings: Map<string, number>;
  /** styleId -> list level, for styles that number their paragraphs (e.g. "List Bullet 2"). */
  lists: Map<string, number>;
}

function readStyles(stylesXml: string | null): Styles {
  const out: Styles = { headings: new Map(), lists: new Map() };
  if (!stylesXml) return out;
  for (const s of children(child(parseXml(stylesXml), 'styles') ?? EMPTY, 'style')) {
    const id = attr(s, 'styleId');
    if (!id) continue;
    const n = child(s, 'name');
    const name = n ? (attr(n, 'val') ?? '').toLowerCase() : '';
    const h = /^heading ([1-6])$/.exec(name);
    if (h) out.headings.set(id, Number(h[1]));
    else if (name === 'title') out.headings.set(id, 1);
    const numPr = child(child(s, 'pPr') ?? EMPTY, 'numPr');
    if (numPr) out.lists.set(id, Number(attr(child(numPr, 'ilvl') ?? EMPTY, 'val') ?? (/ ([2-9])$/.exec(name)?.[1] ? Number(/ ([2-9])$/.exec(name)?.[1]) - 1 : 0)));
  }
  return out;
}

interface Ctx extends Styles {
  out: string[];
}

/** Starts a block (heading, paragraph, table) on its own, after a blank line. */
function block(ctx: Ctx, ...lines: string[]): void {
  if (ctx.out.length && ctx.out[ctx.out.length - 1] !== '') ctx.out.push('');
  ctx.out.push(...lines, '');
}

/**
 * Text of a paragraph's runs; text boxes found inside are rendered after it, into `boxes`. Only <w:t>
 * text is read, so deleted text (<w:delText>), field codes (<w:instrText>) and comment marks never appear.
 */
function runText(e: El, ctx: Ctx, boxes: El[]): string {
  let s = '';
  for (const k of e.kids) {
    if (typeof k === 'string') continue;
    switch (k.name) {
      case 't':
        s += unescapeXml(k.kids.filter((x): x is string => typeof x === 'string').join(''));
        break;
      case 'tab':
        if (e.name !== 'tabs') s += '\t';
        break;
      case 'br':
      case 'cr':
        s += '\n';
        break;
      case 'noBreakHyphen':
        s += '-';
        break;
      // Not text: properties, deleted runs, the duplicate VML copy of a drawing.
      case 'pPr':
      case 'rPr':
      case 'del':
      case 'Fallback':
        break;
      case 'txbxContent':
        boxes.push(k);
        break;
      default:
        s += runText(k, ctx, boxes);
    }
  }
  return s;
}

function paragraph(p: El, ctx: Ctx): { text: string; boxes: El[] } {
  const boxes: El[] = [];
  const text = runText(p, ctx, boxes).replace(/[ \t]+$/gm, '');
  return { text, boxes };
}

function renderParagraph(p: El, ctx: Ctx): void {
  const { text, boxes } = paragraph(p, ctx);
  const pPr = child(p, 'pPr');
  const styleId = attr(child(pPr ?? EMPTY, 'pStyle') ?? EMPTY, 'val') ?? '';
  const level = ctx.headings.get(styleId);
  const numPr = pPr && child(pPr, 'numPr');
  const listLevel = numPr ? Number(attr(child(numPr, 'ilvl') ?? EMPTY, 'val') ?? ctx.lists.get(styleId) ?? 0) : ctx.lists.get(styleId);
  const body = text.trim();
  if (body) {
    if (level) block(ctx, `${'#'.repeat(level)} ${body.replace(/\s*\n\s*/g, ' ')}`);
    else if (listLevel !== undefined) {
      const ilvl = Number.isFinite(listLevel) ? Math.min(Math.max(listLevel, 0), 8) : 0;
      ctx.out.push(`${'  '.repeat(ilvl)}- ${body.replace(/\n/g, ' ')}`);
    } else block(ctx, body.replace(/\n/g, '  \n'));
  }
  for (const b of boxes) renderBlocks(b, ctx);
}

/** A cell's text: its paragraphs and any nested table, on one line. */
function cellText(tc: El, ctx: Ctx): string {
  const parts: string[] = [];
  const walk = (e: El) => {
    for (const k of e.kids) {
      if (typeof k === 'string') continue;
      if (k.name === 'p') {
        const { text, boxes } = paragraph(k, ctx);
        if (text.trim()) parts.push(text.trim());
        for (const b of boxes) walk(b);
      } else if (k.name !== 'tcPr') walk(k);
    }
  };
  walk(tc);
  return parts.join('<br>').replace(/\s+/g, ' ').replace(/\|/g, '\\|');
}

function renderTable(tbl: El, ctx: Ctx): void {
  const rows: string[][] = [];
  const collectRows = (e: El) => {
    for (const k of e.kids) {
      if (typeof k === 'string') continue;
      if (k.name === 'tr') {
        const cells: string[] = [];
        const collectCells = (r: El) => {
          for (const c of r.kids) {
            if (typeof c === 'string') continue;
            if (c.name === 'tc') {
              const tcPr = child(c, 'tcPr');
              const span = Number(attr(child(tcPr ?? EMPTY, 'gridSpan') ?? EMPTY, 'val') ?? 1);
              cells.push(cellText(c, ctx));
              for (let i = 1; i < Math.min(span, 64); i++) cells.push('');
            } else if (c.name === 'sdt' || c.name === 'sdtContent' || c.name === 'customXml') collectCells(c);
          }
        };
        collectCells(k);
        rows.push(cells);
      } else if (k.name === 'sdt' || k.name === 'sdtContent' || k.name === 'customXml') collectRows(k);
    }
  };
  collectRows(tbl);
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (!width) return;
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`;
  const [head, ...rest] = rows;
  block(ctx, line(head ?? []), `|${' --- |'.repeat(width)}`, ...rest.map(line));
}

function renderBlocks(e: El, ctx: Ctx): void {
  for (const k of e.kids) {
    if (typeof k === 'string') continue;
    if (k.name === 'p') renderParagraph(k, ctx);
    else if (k.name === 'tbl') renderTable(k, ctx);
    else if (k.name === 'sdt' || k.name === 'sdtContent' || k.name === 'customXml' || k.name === 'ins' || k.name === 'smartTag') renderBlocks(k, ctx);
  }
}

/** Path of the main document part from _rels/.rels (normally word/document.xml). */
function mainPart(zip: ZipReader, cap: number): string {
  if (zip.has('_rels/.rels')) {
    const rels = zip.read('_rels/.rels', cap).toString('utf8');
    for (const m of rels.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?>/g)) {
      const a = m[1] ?? '';
      if (/Type="[^"]*\/officeDocument"/.test(a)) {
        const t = /Target="([^"]*)"/.exec(a)?.[1];
        if (t) return unescapeXml(t).replace(/^\/+/, '');
      }
    }
  }
  return 'word/document.xml';
}

export function docxToMarkdown(buf: Buffer, o: DocxOptions = {}): string {
  const cap = o.maxXmlBytes ?? 32 * 1024 * 1024;
  const maxChars = o.maxChars ?? 4 * 1024 * 1024;
  let zip: ZipReader;
  try {
    zip = new ZipReader(buf);
  } catch (e) {
    throw new DocxError(e instanceof ZipError ? `Not a readable Word file: ${e.message}` : 'Not a readable Word file.');
  }
  const part = mainPart(zip, cap);
  if (!zip.has(part)) throw new DocxError('Not a Word document (word/document.xml is missing).');
  let docXml: string;
  let stylesXml: string | null = null;
  try {
    docXml = zip.read(part, cap).toString('utf8');
    const stylesPart = `${part.slice(0, part.lastIndexOf('/') + 1)}styles.xml`;
    if (zip.has(stylesPart)) stylesXml = zip.read(stylesPart, cap).toString('utf8');
  } catch (e) {
    throw new DocxError(e instanceof ZipError ? e.message : 'The Word file is damaged.');
  }
  const doc = child(parseXml(docXml), 'document');
  const body = doc && child(doc, 'body');
  if (!body) throw new DocxError('Not a Word document (no document body).');
  const ctx: Ctx = { ...readStyles(stylesXml), out: [] };
  renderBlocks(body, ctx);
  const md = `${ctx.out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  if (md.length > maxChars) throw new DocxError(`The document text is larger than ${maxChars} characters.`);
  return md;
}
