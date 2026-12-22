import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { ProjectQueue } from '../approvals/projectQueue';
import { missingRequired, normalizeHeader, suggestMapping } from '../../../shared/sheetFields';
import { ZipError, ZipReader } from './zip';
import { columnIndex, decodeText, detectHeaderRow, headerSignature, parseCsv, readSheet, SheetError, unescapeXml } from './sheetReader';
import { MappingError, SheetMapping } from './sheetMapping';

const FIXTURE = path.join(__dirname, '__fixtures__', 'openpyxl-cases.xlsx');

// ---------- a small ZIP writer for hand-built packages ----------

interface Part {
  name: string;
  data: string | Buffer;
  method?: 0 | 8 | 12;
  flags?: number;
}

function zip(parts: Part[], o: { count?: number; cdOffset?: number } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const p of parts) {
    const raw = Buffer.from(p.data);
    const method = p.method ?? 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(p.name, 'utf8');
    const flags = (p.flags ?? 0) | 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(o.count ?? parts.length, 8);
  eocd.writeUInt16LE(o.count ?? parts.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(o.cdOffset ?? offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const ROOT_RELS = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

/** A workbook with the given sheets (XML of <sheetData> content) and optional shared strings. */
function xlsx(sheets: { name: string; data: string; state?: string }[], sst?: string, extra: Part[] = []): Buffer {
  const wb = `<workbook ${NS}><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ''} r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;
  const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
    .map((_s, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('')}${sst ? `<Relationship Id="rIdS" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>` : ''}</Relationships>`;
  return zip([
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'xl/workbook.xml', data: wb },
    { name: 'xl/_rels/workbook.xml.rels', data: rels },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: `<worksheet ${NS}><sheetData>${s.data}</sheetData></worksheet>` })),
    ...(sst ? [{ name: 'xl/sharedStrings.xml', data: `<sst ${NS}>${sst}</sst>` }] : []),
    ...extra,
  ]);
}

const inl = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;

// ---------- zip ----------

describe('ZipReader (untrusted archives)', () => {
  it('reads stored and deflated parts', () => {
    const z = new ZipReader(zip([{ name: 'a.txt', data: 'stored', method: 0 }, { name: 'dir/b.xml', data: '<b>deflated</b>' }]));
    expect(z.names()).toEqual(['a.txt', 'dir/b.xml']);
    expect(z.read('a.txt', 100).toString()).toBe('stored');
    expect(z.read('dir/b.xml', 100).toString()).toBe('<b>deflated</b>');
    expect(z.has('c')).toBe(false);
    expect(() => z.read('c', 100)).toThrow(/Missing part "c"/);
  });

  it('stops a zip bomb at the output cap, whatever the archive claims', () => {
    const z = new ZipReader(zip([{ name: 'bomb.xml', data: Buffer.alloc(8 * 1024 * 1024) }]));
    expect(() => z.read('bomb.xml', 1024 * 1024)).toThrow(/larger than 1048576 bytes once unpacked/);
    expect(z.read('bomb.xml', 8 * 1024 * 1024).length).toBe(8 * 1024 * 1024);
  });

  it('caps stored parts too', () => {
    const z = new ZipReader(zip([{ name: 'big', data: Buffer.alloc(2000), method: 0 }]));
    expect(() => z.read('big', 1000)).toThrow(/larger than 1000 bytes/);
  });

  it('refuses encrypted entries, ZIP64, unknown methods and damaged archives', () => {
    expect(() => new ZipReader(zip([{ name: 'a', data: 'x', flags: 1 }]))).toThrow(/encrypted/);
    expect(() => new ZipReader(zip([{ name: 'a', data: 'x' }], { count: 0xffff }))).toThrow(/ZIP64/);
    expect(() => new ZipReader(zip([{ name: 'a', data: 'x' }], { count: 10_001 }))).toThrow(/too many entries/);
    expect(() => new ZipReader(zip([{ name: 'a', data: 'x' }], { cdOffset: 5000 }))).toThrow(/damaged/);
    expect(() => new ZipReader(zip([{ name: 'a', data: 'x' }], { count: 2 }))).toThrow(/damaged/);
    expect(() => new ZipReader(Buffer.from('not a zip at all, just text'))).toThrow(ZipError);
    expect(() => new ZipReader(Buffer.alloc(5))).toThrow(/Not a ZIP/);
    expect(() => new ZipReader(zip([{ name: 'a', data: 'x', method: 12 }])).read('a', 10)).toThrow(/unsupported compression method \(12\)/);
  });

  it('refuses a local header that is not one, and corrupt deflate data', () => {
    const good = zip([{ name: 'a', data: 'hello world' }]);
    const badLocal = Buffer.from(good);
    badLocal.writeUInt32LE(0, 0);
    expect(() => new ZipReader(badLocal).read('a', 100)).toThrow(/bad local header/);
    const badData = Buffer.from(good);
    badData.fill(0xff, 31, 36);
    expect(() => new ZipReader(badData).read('a', 100)).toThrow(/damaged/);
  });
});

// ---------- xlsx ----------

describe('readSheet .xlsx', () => {
  it('reads a real openpyxl workbook: tabs, hidden state, empty and merged rows, inline strings, types', async () => {
    const tabs = readSheet('xlsx', await fs.readFile(FIXTURE), { maxRows: 30 });
    expect(tabs.map((t) => [t.name, t.hidden])).toEqual([['Login cases', false], ['Bugs found', false], ['Notes', true]]);
    const login = tabs[0]!.rows;
    expect(login[0]).toEqual(['Login module – test cases']);
    expect(login[1]).toEqual([]);
    expect(login[2]).toEqual(['TC ID', 'Test Case Title', 'Module', 'Pre-conditions', 'Test Steps', 'Expected Result', 'Priority']);
    expect(login[3]).toEqual(['TC-01', 'Valid login', 'Login', 'User exists', '1. Open login\n2. Enter valid creds', 'Dashboard shown', '1']);
    expect(login[4]).toEqual(['TC-02', 'Wrong password <&> "quoted"', 'Login', '', 'Enter wrong password', 'Error: ‘Invalid’', '2']);
    expect(login[5]).toEqual(['TC-03', 'Remember me', 'Login', '', 'Tick box', 'Session kept', 'TRUE']);
    expect(login).toHaveLength(6);
    expect(detectHeaderRow(login)).toBe(2);
    expect(tabs[1]!.rows[0]).toEqual(['Bug ID', 'Summary', 'Severity', 'Status', 'Steps to reproduce', 'Actual Result']);
    expect(tabs[2]!.rows).toEqual([['internal']]);
  });

  it('shared strings (phonetic runs dropped, rich text joined), prefixed XML, _xHHHH_ escapes, gaps and errors', () => {
    const sst = '<si><t>Title</t></si><si><r><t>Ste</t></r><r><t xml:space="preserve">ps</t></r></si><si><t>漢字</t><rPh sb="0" eb="2"><t>カンジ</t></rPh></si><si/>';
    const data = `<x:row r="2"><x:c r="A2" t="s"><x:v>0</x:v></x:c><x:c r="C2" t="s"><x:v>1</x:v></x:c><x:c r="D2" t="s"><x:v>2</x:v></x:c><x:c r="E2" t="s"><x:v>3</x:v></x:c></x:row>`
      + `<x:row r="3"><x:c r="A3" t="str"><x:v>line_x000D_two</x:v></x:c><x:c r="B3" t="e"><x:v>#N/A</x:v></x:c><x:c r="C3"><x:v>3.5</x:v></x:c><x:c r="D3" t="s"><x:v>99</x:v></x:c><x:c r="E3" t="b"><x:v>0</x:v></x:c></x:row>`;
    const expected = [[], ['Title', '', 'Steps', '漢字', ''], ['line\rtwo', '#N/A', '3.5', '', 'FALSE']];
    expect(readSheet('xlsx', xlsxPrefixed(data, sst), { maxRows: 10 })[0]!.rows).toEqual(expected);
    // The same content without prefixes, through the plain builder.
    const plain = (xml: string) => xml.replace(/<(\/?)x:/g, '<$1');
    expect(readSheet('xlsx', xlsx([{ name: 'S', data: plain(data) }], sst), { maxRows: 10 })[0]!.rows).toEqual(expected);
  });

  it('keeps row numbers: rows without r follow on, cells without r fill left to right; maxRows and maxCols apply', () => {
    const data = `<row>${inl('A1', 'a')}</row><row r="4"><c t="inlineStr"><is><t>x</t></is></c><c t="inlineStr"><is><t>y</t></is></c>${inl('E4', 'e')}</row><row>${inl('A5', 'z')}</row>`;
    const all = readSheet('xlsx', xlsx([{ name: 'S', data }]), { maxRows: 10 })[0]!.rows;
    expect(all).toEqual([['a'], [], [], ['x', 'y', '', '', 'e'], ['z']]);
    expect(readSheet('xlsx', xlsx([{ name: 'S', data }]), { maxRows: 2 })[0]!.rows).toEqual([['a'], []]);
    expect(readSheet('xlsx', xlsx([{ name: 'S', data }]), { maxRows: 10, maxCols: 2 })[0]!.rows[3]).toEqual(['x', 'y']);
  });

  it('skips chart sheets and missing parts; follows the root relationship to the workbook', () => {
    const wb = `<workbook ${NS}><sheets><sheet name="Chart" sheetId="1" r:id="rId1"/><sheet name="Gone" sheetId="2" r:id="rId2"/><sheet name="Data" sheetId="3" r:id="rId3"/></sheets></workbook>`;
    const rels = `<Relationships xmlns="x"><Relationship Id="rId1" Type="${REL}/chartsheet" Target="chartsheets/c1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/none.xml"/><Relationship Id="rId3" Type="${REL}/worksheet" Target="/book/ws/../ws/data.xml"/></Relationships>`;
    const buf = zip([
      { name: '_rels/.rels', data: ROOT_RELS.replace('xl/workbook.xml', 'book/main.xml') },
      { name: 'book/main.xml', data: wb },
      { name: 'book/_rels/main.xml.rels', data: rels },
      { name: 'book/chartsheets/c1.xml', data: '<chartsheet/>' },
      { name: 'book/ws/data.xml', data: `<worksheet ${NS}><sheetData><row r="1">${inl('A1', 'ok')}</row></sheetData></worksheet>` },
    ]);
    expect(readSheet('xlsx', buf, { maxRows: 5 })).toEqual([{ name: 'Data', hidden: false, rows: [['ok']] }]);
  });

  it('explains files that are not usable workbooks', () => {
    expect(() => readSheet('xlsx', Buffer.from('plain text'), { maxRows: 5 })).toThrow(SheetError);
    expect(() => readSheet('xlsx', Buffer.from('plain text'), { maxRows: 5 })).toThrow(/cannot be read: Not a ZIP/);
    expect(() => readSheet('xlsx', zip([{ name: 'word/document.xml', data: '<w/>' }]), { maxRows: 5 })).toThrow(/no workbook/);
    const noSheets = zip([{ name: 'xl/workbook.xml', data: `<workbook ${NS}><sheets/></workbook>` }]);
    expect(() => readSheet('xlsx', noSheets, { maxRows: 5 })).toThrow(/no worksheets/);
    const bomb = xlsx([{ name: 'S', data: `<row r="1">${inl('A1', 'x'.repeat(5000))}</row>` }]);
    expect(() => readSheet('xlsx', bomb, { maxRows: 5, maxPartBytes: 2000 })).toThrow(/cannot be read: .*larger than 2000 bytes/);
    expect(() => readSheet('pdf', Buffer.from(''), { maxRows: 5 })).toThrow(/not a sheet format/);
  });
});

/** Like xlsx(), with every element of the worksheet and shared strings in an "x:" namespace prefix. */
function xlsxPrefixed(data: string, sst: string): Buffer {
  const XNS = 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const prefix = (xml: string) => xml.replace(/<(\/?)(si|r|t|rPh)\b/g, '<$1x:$2');
  const wb = `<x:workbook ${XNS}><x:sheets><x:sheet name="S" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`;
  const rels = `<Relationships xmlns="x"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
  return zip([
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'xl/workbook.xml', data: wb },
    { name: 'xl/_rels/workbook.xml.rels', data: rels },
    { name: 'xl/worksheets/sheet1.xml', data: `<x:worksheet ${XNS}><x:sheetData>${data}</x:sheetData></x:worksheet>` },
    { name: 'xl/sharedStrings.xml', data: `<x:sst ${XNS}>${prefix(sst)}</x:sst>` },
  ]);
}

// ---------- csv and text ----------

describe('readSheet .csv', () => {
  it('RFC 4180: quotes, doubled quotes, delimiters and newlines inside quotes, CRLF, last line without newline', () => {
    const text = 'Title,Steps,Expected\r\n"Login, valid","1. a\r\n2. b","says ""hi"""\r\nLast,x,y';
    expect(parseCsv(text, 10)).toEqual([['Title', 'Steps', 'Expected'], ['Login, valid', '1. a\r\n2. b', 'says "hi"'], ['Last', 'x', 'y']]);
  });

  it('picks ; or TAB when the first line says so; stops at maxRows', () => {
    expect(parseCsv('a;b;c\n1,5;2;3\n', 10)).toEqual([['a', 'b', 'c'], ['1,5', '2', '3']]);
    expect(parseCsv('a\tb\nx,y\tz', 10)).toEqual([['a', 'b'], ['x,y', 'z']]);
    expect(parseCsv('a\nb\nc\nd', 2)).toEqual([['a'], ['b']]);
    // A title line without delimiters above a ;-separated header.
    expect(parseCsv('Sprint 9 cases\nID;Title, short;Steps\n1;a;b\n', 10)).toEqual([['Sprint 9 cases'], ['ID', 'Title, short', 'Steps'], ['1', 'a', 'b']]);
    expect(parseCsv('', 5)).toEqual([]);
  });

  it('decodes UTF-8 (with or without BOM), UTF-16 with BOM, else Windows-1252', () => {
    expect(decodeText(Buffer.from('﻿Títle', 'utf8'))).toBe('Títle');
    expect(decodeText(Buffer.from('Títle', 'utf8'))).toBe('Títle');
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Títle', 'utf16le')]))).toBe('Títle');
    const be = Buffer.from('Ti', 'utf16le').swap16();
    expect(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), be]))).toBe('Ti');
    expect(decodeText(Buffer.from([0x54, 0xed, 0x74, 0x93, 0x71, 0x94]))).toBe('Tít“q”');
    expect(decodeText(Buffer.from([0x80, 0x96, 0x97, 0x85, 0x99, 0x9f, 0x81, 0xa0, 0xff]))).toBe('€–—…™Ÿ\u0081 ÿ');
  });

  it('cuts CSV rows to maxCols and names the single tab CSV', () => {
    expect(readSheet('csv', Buffer.from('a,b,c\n1,2,3'), { maxRows: 5, maxCols: 2 })).toEqual([{ name: 'CSV', hidden: false, rows: [['a', 'b'], ['1', '2']] }]);
  });
});

describe('helpers', () => {
  it('unescapeXml and columnIndex', () => {
    expect(unescapeXml('&lt;a&gt; &amp;amp; &quot;&apos; &#65;&#x42; &#0; &bogus; _x0009_')).toBe('<a> &amp; "\' AB  &bogus; \t');
    expect([columnIndex('A1'), columnIndex('Z9'), columnIndex('AA1'), columnIndex('xfd3'), columnIndex('12')]).toEqual([0, 25, 26, 16383, -1]);
  });

  it('detectHeaderRow skips titles, blanks and numeric rows', () => {
    expect(detectHeaderRow([['Report'], [], ['ID', 'Title', 'Steps']])).toBe(2);
    expect(detectHeaderRow([['1', '2', '3'], ['a', 'b', 'c']])).toBe(1);
    expect(detectHeaderRow([['a', '', '', ''], ['Only', 'two'], ['w', 'x', 'y', 'z', 'v']])).toBe(2);
    expect(detectHeaderRow([])).toBe(0);
  });

  it('headerSignature ignores case, spacing and trailing blanks, not order or text', () => {
    const s = headerSignature(['Title', 'Test  Steps', 'Expected']);
    expect(headerSignature([' title ', 'TEST STEPS', 'expected', '', ' '])).toBe(s);
    expect(headerSignature(['Test Steps', 'Title', 'Expected'])).not.toBe(s);
    expect(headerSignature(['Title', 'Steps', 'Expected'])).not.toBe(s);
    expect(s).toMatch(/^[a-f0-9]{64}$/);
  });

  it('suggestMapping uses each header once, ignores trailing punctuation; missingRequired checks the row', () => {
    const headers = ['S No.', 'Test Case Name', 'Description', 'Steps:', 'Expected Result*', 'Status'];
    expect(suggestMapping('test-cases', headers)).toEqual({ id: 'S No.', title: 'Test Case Name', steps: 'Steps:', expected: 'Expected Result*' });
    expect(suggestMapping('bugs', ['Summary', 'Description', 'Priority', 'Severity'])).toEqual({ title: 'Summary', severity: 'Severity' });
    expect(suggestMapping('bugs', ['Priority', 'Summary'])).toEqual({ title: 'Summary', severity: 'Priority' });
    expect(missingRequired('bugs', { title: 'Summary', id: 'Gone' }, ['Summary'])).toEqual(['id', 'status']);
    expect(normalizeHeader(' Ｔｅｓｔ  ID ')).toBe('test id');
  });
});

// ---------- mapping service ----------

const APP = {
  schemaVersion: 1, name: 'Demo', slug: 'demo', platforms: ['web'],
  web: {
    baseUrls: { main: 'https://staging.demo.example.com' }, allowedDomains: ['staging.demo.example.com'],
    loginType: 'password', roles: ['viewer'], loginCheckUrl: 'https://staging.demo.example.com/me', loggedInSelector: '#avatar', exploreRole: 'viewer',
  },
} as const;

let tmp: string;
let root: string;
let changed: string[];

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-sheets-')));
  root = path.join(tmp, 'data');
  await fs.mkdir(root);
  changed = [];
  const s = new FileStore(root);
  await s.writeData('workbench', 'workbench.yaml', { schemaVersion: 1, qaIdentity: { name: 'QA', code: 'QA01' } });
  await s.writeData('app', 'apps/demo/app.yaml', APP as never);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const svc = () => new SheetMapping(() => new FileStore(root), new ProjectQueue(), (s) => void changed.push(s));

/** Puts a sheet file in the project and records it in the manifest of its type. */
async function addSheet(id: string, file: string, content: Buffer | string, dir = 'sheets/test-cases', docType = 'test-case-sheet') {
  const rel = `${dir}/${id}/raw/${file}`;
  await fs.mkdir(path.join(root, 'apps/demo', path.dirname(rel)), { recursive: true });
  await fs.writeFile(path.join(root, 'apps/demo', rel), content);
  const s = new FileStore(root);
  const mPath = `apps/demo/${dir}/manifest.yaml`;
  const m = await s.readData('docManifest', mPath).catch(() => ({ schemaVersion: 1, docType, entries: [] as never[] }));
  const entry = { id, title: id, date: '2026-12-22', status: 'current', files: [rel], hash: 'a'.repeat(64), uploadedBy: 'QA (QA01)', uploadedAt: '2026-12-22T09:30:00.000Z' };
  await s.writeData('docManifest', mPath, { ...m, entries: [...m.entries, entry] } as never);
}
const columnsFile = (dir = 'sheets/test-cases') => new FileStore(root).readData('columns', `apps/demo/${dir}/columns.yaml`);

describe('SheetMapping (FR-02 US-DI-02)', () => {
  it('inspect: detected header, suggested mapping, missing required fields (AC1, AC3)', async () => {
    await addSheet('cases', 'cases.xlsx', await fs.readFile(FIXTURE));
    const r = await svc().inspect('demo', 'test-case-sheet', 'cases');
    expect(r.kind).toBe('test-cases');
    const [login, bugs, notes] = r.tabs;
    expect(login).toMatchObject({
      name: 'Login cases', hidden: false, headerRow: 2, saved: null, knownRows: [],
      headers: ['TC ID', 'Test Case Title', 'Module', 'Pre-conditions', 'Test Steps', 'Expected Result', 'Priority'],
      suggested: { id: 'TC ID', title: 'Test Case Title', module: 'Module', preconditions: 'Pre-conditions', steps: 'Test Steps', expected: 'Expected Result', priority: 'Priority' },
      missing: [],
    });
    expect(login!.rows).toHaveLength(6);
    expect(bugs).toMatchObject({ headerRow: 0, suggested: { title: 'Summary' }, missing: ['steps', 'expected'] });
    expect(notes).toMatchObject({ hidden: true, headers: ['internal'], missing: ['title', 'steps', 'expected'] });
  });

  it('save writes columns.yaml keyed by the header signature; the same header is recognised in another file and tab (AC2)', async () => {
    await addSheet('cases', 'cases.xlsx', await fs.readFile(FIXTURE));
    const m = svc();
    const cols = { id: 'TC ID', title: 'Test Case Title', steps: 'Test Steps', expected: 'Expected Result' };
    expect(await m.save('demo', 'test-case-sheet', 'cases', 'Login cases', 2, cols)).toEqual({ missing: [] });
    const sig = headerSignature(['TC ID', 'Test Case Title', 'Module', 'Pre-conditions', 'Test Steps', 'Expected Result', 'Priority']);
    expect(await columnsFile()).toEqual({ schemaVersion: 1, mappings: [{ headerSignature: sig, sheetType: 'test-cases', columns: cols }] });
    expect(changed).toEqual(['demo']);

    // A CSV with the same header (different case and spacing) on row 2, below a title line.
    await addSheet('later', 'later.csv', 'Sprint 9 cases\ntc id,TEST CASE TITLE,module,Pre-conditions,Test  Steps,Expected Result,Priority\nTC-9,x,y,z,s,e,1\n');
    const later = (await m.inspect('demo', 'test-case-sheet', 'later')).tabs[0]!;
    // The saved mapping is shown with this sheet's own header texts, so nothing is reported missing.
    expect(later).toMatchObject({ headerRow: 1, knownRows: [1], missing: [], saved: { id: 'tc id', title: 'TEST CASE TITLE', steps: 'Test Steps', expected: 'Expected Result' } });
  });

  it('a known header row wins over the detected one', async () => {
    await addSheet('a', 'a.csv', 'Name,Kind\nTitle,Steps,Expected\n1,2,3');
    const m = svc();
    expect((await m.inspect('demo', 'test-case-sheet', 'a')).tabs[0]!.headerRow).toBe(0);
    await m.save('demo', 'test-case-sheet', 'a', 'CSV', 1, { title: 'Title', steps: 'Steps', expected: 'Expected' });
    expect((await m.inspect('demo', 'test-case-sheet', 'a')).tabs[0]).toMatchObject({ headerRow: 1, knownRows: [1], missing: [] });
  });

  it('saving again replaces the mapping of that header; other headers and the other sheet type are kept', async () => {
    await addSheet('a', 'a.csv', 'Title,Steps,Expected\n');
    await addSheet('b', 'b.csv', 'Name,Procedure\n');
    await addSheet('bug', 'bug.csv', 'Title,Steps,Expected\n', 'sheets/bugs', 'bug-sheet');
    const m = svc();
    await m.save('demo', 'test-case-sheet', 'a', 'CSV', 0, { title: 'Title' });
    await m.save('demo', 'test-case-sheet', 'b', 'CSV', 0, { title: 'Name', steps: 'Procedure' });
    expect(await m.save('demo', 'test-case-sheet', 'a', 'CSV', 0, { title: 'Title', steps: 'Steps', expected: '' })).toEqual({ missing: ['expected'] });
    expect(await m.save('demo', 'bug-sheet', 'bug', 'CSV', 0, { title: 'Title', steps: 'Steps' })).toEqual({ missing: ['id', 'status'] });
    const tc = await columnsFile();
    expect(tc.mappings.map((x) => x.columns)).toEqual([{ title: 'Name', steps: 'Procedure' }, { title: 'Title', steps: 'Steps' }]);
    expect((await columnsFile('sheets/bugs')).mappings).toEqual([{ headerSignature: headerSignature(['Title', 'Steps', 'Expected']), sheetType: 'bugs', columns: { title: 'Title', steps: 'Steps' } }]);
    // The same header saved for bugs is not offered for test cases, and the reverse.
    expect((await m.inspect('demo', 'test-case-sheet', 'a')).tabs[0]!.saved).toEqual({ title: 'Title', steps: 'Steps' });
  });

  it('save checks fields, headers, the row and the tab', async () => {
    await addSheet('a', 'a.csv', `Title,Steps,Expected,${'L'.repeat(201)}\n\n`);
    const m = svc();
    const save = (tab: string, row: number, cols: Record<string, string>) => m.save('demo', 'test-case-sheet', 'a', tab, row, cols);
    await expect(save('CSV', 0, { severity: 'Title' })).rejects.toThrow(/"severity" is not a test-case field/);
    await expect(save('CSV', 0, { title: 'Nope' })).rejects.toThrow(/"Nope" is not a column of row 1/);
    await expect(save('CSV', 0, { title: 'Title', steps: 'Title' })).rejects.toThrow(/mapped to more than one field/);
    await expect(save('CSV', 0, { title: 'L'.repeat(201) })).rejects.toThrow(/longer than 200 characters/);
    await expect(save('CSV', 0, { title: '' })).rejects.toThrow(/Map at least one column/);
    await expect(save('CSV', 1, { title: 'Title' })).rejects.toThrow(/Row 2 of "CSV" is empty/);
    await expect(save('CSV', 10, { title: 'Title' })).rejects.toThrow(/first 10 rows/);
    await expect(save('CSV', -1, { title: 'Title' })).rejects.toThrow(/first 10 rows/);
    await expect(save('Other', 0, { title: 'Title' })).rejects.toThrow(/No tab "Other"/);
    await expect(m.save('demo', 'bug-sheet', 'a', 'CSV', 0, { title: 'Title' })).rejects.toThrow(/No sheets uploaded yet/);
    await expect(columnsFile()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(changed).toEqual([]);
  });

  it('a mapping of the other sheet type in columns.yaml (hand-edited) is not used', async () => {
    await addSheet('a', 'a.csv', 'Title,Steps,Expected\n');
    const sig = headerSignature(['Title', 'Steps', 'Expected']);
    await new FileStore(root).writeData('columns', 'apps/demo/sheets/test-cases/columns.yaml', { schemaVersion: 1, mappings: [{ headerSignature: sig, sheetType: 'bugs', columns: { title: 'Steps' } }] });
    const t = (await svc().inspect('demo', 'test-case-sheet', 'a')).tabs[0]!;
    expect(t).toMatchObject({ saved: null, knownRows: [], suggested: { title: 'Title', steps: 'Steps', expected: 'Expected' } });
    await svc().save('demo', 'test-case-sheet', 'a', 'CSV', 0, { title: 'Title' });
    expect((await columnsFile()).mappings.map((m) => m.sheetType)).toEqual(['bugs', 'test-cases']);
  });

  it('a damaged columns.yaml is reported and never overwritten', async () => {
    await addSheet('a', 'a.csv', 'Title,Steps\n');
    const p = path.join(root, 'apps/demo/sheets/test-cases/columns.yaml');
    await fs.writeFile(p, 'schemaVersion: 1\nmappings: [ {broken\n');
    const m = svc();
    await expect(m.inspect('demo', 'test-case-sheet', 'a')).rejects.toThrow(MappingError);
    await expect(m.save('demo', 'test-case-sheet', 'a', 'CSV', 0, { title: 'Title' })).rejects.toThrow(/columns\.yaml cannot be used .*nothing was changed/);
    expect(await fs.readFile(p, 'utf8')).toBe('schemaVersion: 1\nmappings: [ {broken\n');
  });

  it('refuses a manifest entry that points outside the sheet folder, and explains missing or unreadable files', async () => {
    await addSheet('a', 'a.csv', 'Title\n');
    const s = new FileStore(root);
    const mPath = 'apps/demo/sheets/test-cases/manifest.yaml';
    const m = await s.readData('docManifest', mPath);
    const base = m.entries[0]!;
    await fs.mkdir(path.join(root, 'apps/demo/docs/prd/x/raw'), { recursive: true });
    await fs.writeFile(path.join(root, 'apps/demo/docs/prd/x/raw/p.csv'), 'secret,stuff\n');
    const entries = [
      base,
      { ...base, id: 'other', files: ['docs/prd/x/raw/p.csv'] },
      { ...base, id: 'prefix', files: ['sheets/test-cases-evil/p.csv'] },
      { ...base, id: 'gone', files: ['sheets/test-cases/gone/raw/g.csv'] },
      { ...base, id: 'bad', files: ['sheets/test-cases/bad/raw/b.xlsx'] },
    ];
    await s.writeData('docManifest', mPath, { ...m, entries } as never);
    await fs.mkdir(path.join(root, 'apps/demo/sheets/test-cases/bad/raw'), { recursive: true });
    await fs.writeFile(path.join(root, 'apps/demo/sheets/test-cases/bad/raw/b.xlsx'), 'not a zip');
    const svcx = svc();
    await expect(svcx.inspect('demo', 'test-case-sheet', 'other')).rejects.toThrow(/outside sheets\/test-cases\//);
    await expect(svcx.inspect('demo', 'test-case-sheet', 'prefix')).rejects.toThrow(/outside sheets\/test-cases\//);
    await expect(svcx.inspect('demo', 'test-case-sheet', 'gone')).rejects.toThrow(/The file of "gone" is missing/);
    await expect(svcx.inspect('demo', 'test-case-sheet', 'bad')).rejects.toThrow(/The \.xlsx file cannot be read/);
    await expect(svcx.inspect('demo', 'test-case-sheet', 'nope')).rejects.toThrow(/No sheet "nope"/);
  });

  it('refuses a sheet file that is a symlink out of the data folder', async () => {
    await addSheet('a', 'a.csv', 'Title\n');
    const target = path.join(tmp, 'outside.csv');
    await fs.writeFile(target, 'Secret,Data\n');
    const link = path.join(root, 'apps/demo/sheets/test-cases/a/raw/a.csv');
    await fs.rm(link);
    await fs.symlink(target, link);
    await expect(svc().inspect('demo', 'test-case-sheet', 'a')).rejects.toThrow(/cannot be read/);
  });

  it('long cells are cut in the preview, not in the headers', async () => {
    await addSheet('a', 'a.csv', `Title,Steps\n${'x'.repeat(300)},y\n`);
    const t = (await svc().inspect('demo', 'test-case-sheet', 'a')).tabs[0]!;
    expect(t.rows[1]![0]).toBe(`${'x'.repeat(200)}…`);
  });

  it('saves for one project run one at a time', async () => {
    await addSheet('a', 'a.csv', 'Title,Steps,Expected\n');
    await addSheet('b', 'b.csv', 'Name,Procedure\n');
    const m = svc();
    await Promise.all([m.save('demo', 'test-case-sheet', 'a', 'CSV', 0, { title: 'Title' }), m.save('demo', 'test-case-sheet', 'b', 'CSV', 0, { title: 'Name' })]);
    expect((await columnsFile()).mappings).toHaveLength(2);
  });
});
