import { readFileSync } from 'node:fs';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { DocxError, docxToMarkdown, parseXml } from './docxToMarkdown';

// A small ZIP writer for hand-built packages (deflate, UTF-8 names).
function zip(parts: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [n, data] of Object.entries(parts)) {
    const raw = Buffer.from(data);
    const body = deflateRawSync(raw);
    const name = Buffer.from(n);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(8, 10);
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
  eocd.writeUInt16LE(Object.keys(parts).length, 8);
  eocd.writeUInt16LE(Object.keys(parts).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const doc = (body: string, styles?: string, extra: Record<string, string> = {}) =>
  zip({ 'word/document.xml': `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`, ...(styles ? { 'word/styles.xml': `<w:styles ${W}>${styles}</w:styles>` } : {}), ...extra });
const p = (inner: string, pPr = '') => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`;
const r = (t: string) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`;

describe('docxToMarkdown', () => {
  it('a document written by python-docx 1.2.0: title, headings, lists, table with merged cell and nested table, breaks, Unicode', () => {
    const md = docxToMarkdown(readFileSync(path.join(__dirname, '__fixtures__', 'python-docx-sample.docx')));
    expect(md).toBe(
      [
        '# Login module PRD',
        '',
        'Users sign in with email and password & may use OTP.',
        '',
        '# Acceptance criteria',
        '',
        '- Valid credentials open the dashboard',
        '- Wrong password shows "Invalid login"',
        '  - After 5 attempts the account locks',
        '- Enter the email',
        '',
        '## Fields',
        '',
        '| Field | Rule | Notes |',
        '| --- | --- | --- |',
        '| Email | Required \\| valid format | nested A<br>nested B |',
        '| Password | 8+ chars<br>masked |  |',
        '',
        'Line one  ',
        'line two\tafter tab',
        '',
        'Ünïcode — “quotes” ✓ हिन्दी',
        '',
      ].join('\n'),
    );
  });

  it('headings by style name in any UI language; direct numbering; entities', () => {
    const styles = '<w:style w:styleId="berschrift2"><w:name w:val="heading 2"/></w:style><w:style w:styleId="Titel"><w:name w:val="Title"/></w:style><w:style w:styleId="Normal"><w:name w:val="Normal"/></w:style>';
    const md = docxToMarkdown(
      doc(
        p(r('Anmeldung'), '<w:pStyle w:val="Titel"/>') +
          p(r('Ablauf'), '<w:pStyle w:val="berschrift2"/>') +
          p(r('erste &amp; &lt;zweite&gt; &#x2713;'), '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="3"/></w:numPr>') +
          p(r('plain'), '<w:pStyle w:val="Normal"/>'),
        styles,
      ),
    );
    expect(md).toBe('# Anmeldung\n\n## Ablauf\n\n  - erste & <zweite> ✓\n\nplain\n');
  });

  it('tracked changes show the result (insertions kept, deletions dropped); field codes, comments and footnote marks are dropped', () => {
    const md = docxToMarkdown(
      doc(
        p(`${r('Login ')}<w:ins w:id="1">${r('now ')}</w:ins><w:del w:id="2"><w:r><w:delText>never </w:delText></w:r></w:del>${r('works')}`) +
          p(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE \\* MERGEFORMAT </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r('7')}<w:r><w:fldChar w:fldCharType="end"/></w:r>`) +
          p(`${r('see')}<w:r><w:footnoteReference w:id="1"/></w:r><w:commentRangeStart w:id="0"/>${r(' this')}<w:r><w:commentReference w:id="0"/></w:r>`),
        undefined,
        { 'word/comments.xml': `<w:comments ${W}><w:comment w:id="0">${p(r('SECRET REVIEW NOTE'))}</w:comment></w:comments>` },
      ),
    );
    expect(md).toBe('Login now works\n\n7\n\nsee this\n');
  });

  it('a text box appears once (the VML fallback copy is skipped), after its paragraph', () => {
    const box = `<w:txbxContent>${p(r('Box text'))}</w:txbxContent>`;
    const md = docxToMarkdown(
      doc(p(`${r('Before')}<w:r><mc:AlternateContent xmlns:mc="m"><mc:Choice Requires="wps"><w:drawing><wps:txbx xmlns:wps="x">${box}</wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox xmlns:v="v">${box}</v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r>`) + p(r('After'))),
    );
    expect(md).toBe('Before\n\nBox text\n\nAfter\n');
  });

  it('tables: content controls, gridSpan, pipes, line breaks inside a cell, ragged rows, empty table', () => {
    const tc = (inner: string, span = 1) => `<w:tc>${span > 1 ? `<w:tcPr><w:gridSpan w:val="${span}"/></w:tcPr>` : ''}${inner}</w:tc>`;
    const md = docxToMarkdown(
      doc(
        `<w:tbl><w:tr>${tc(p(r('A')))}${tc(p(r('B')))}${tc(p(r('C')))}</w:tr><w:sdt><w:sdtContent><w:tr>${tc(p(r('wide')), 2)}${tc(p(`${r('x|y')}<w:r><w:br/></w:r>${r('z')}`))}</w:tr></w:sdtContent></w:sdt><w:tr>${tc(p(r('short')))}</w:tr></w:tbl>` +
          '<w:tbl></w:tbl>' +
          p(r('end')),
      ),
    );
    expect(md).toBe('| A | B | C |\n| --- | --- | --- |\n| wide |  | x\\|y z |\n| short |  |  |\n\nend\n');
  });

  it('paragraphs and tables inside content controls, custom XML and tracked insertions are kept', () => {
    const md = docxToMarkdown(
      doc(
        `<w:sdt><w:sdtPr><w:alias w:val="Owner"/></w:sdtPr><w:sdtContent>${p(r('In a control'))}</w:sdtContent></w:sdt>` +
          `<w:customXml w:element="x">${p(r('In custom XML'))}</w:customXml>` +
          `<w:ins w:id="5">${p(r('Inserted paragraph'))}</w:ins>`,
      ),
    );
    expect(md).toBe('In a control\n\nIn custom XML\n\nInserted paragraph\n');
  });

  it('the main part is found through _rels/.rels', () => {
    const buf = zip({
      '_rels/.rels': '<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/word/main.xml"/></Relationships>',
      'word/main.xml': `<w:document ${W}><w:body>${p(r('custom part'))}</w:body></w:document>`,
      'word/document.xml': `<w:document ${W}><w:body>${p(r('decoy'))}</w:body></w:document>`,
    });
    expect(docxToMarkdown(buf)).toBe('custom part\n');
  });

  it('refuses what is not a Word document, and anything over the size limits', () => {
    expect(() => docxToMarkdown(Buffer.from('%PDF-1.7 not a zip'))).toThrow(DocxError);
    expect(() => docxToMarkdown(zip({ 'xl/workbook.xml': '<workbook/>' }))).toThrow(/word\/document.xml is missing/);
    expect(() => docxToMarkdown(zip({ 'word/document.xml': '<w:document><w:nobody/></w:document>' }))).toThrow(/no document body/);
    const big = doc(p(r('x'.repeat(5000))));
    expect(() => docxToMarkdown(big, { maxXmlBytes: 1000 })).toThrow(/larger than 1000 bytes/);
    expect(() => docxToMarkdown(big, { maxChars: 100 })).toThrow(/larger than 100 characters/);
    expect(docxToMarkdown(doc(''))).toBe('\n');
  });

  it('broken or hostile XML does not throw or hang: unbalanced tags, deep nesting, DOCTYPE text', () => {
    expect(docxToMarkdown(doc(`<w:p>${r('open')}</w:tbl></w:tc>${r(' still')}`))).toBe('open still\n');
    const deep = '<w:sdt><w:sdtContent>'.repeat(5000) + p(r('deep')) + '</w:sdtContent></w:sdt>'.repeat(5000);
    const t = Date.now();
    docxToMarkdown(doc(deep));
    expect(Date.now() - t).toBeLessThan(5000);
    expect(docxToMarkdown(doc(`<!DOCTYPE x [<!ENTITY e "BOOM">]>${p(r('&e;safe'))}`))).toBe('&e;safe\n'); // never expanded to BOOM
    expect(parseXml('<a><![CDATA[<b>]]></a>').kids).toEqual([{ name: 'a', attrs: '', kids: ['<b>'] }]);
  });
});
