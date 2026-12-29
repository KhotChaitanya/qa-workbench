import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../../fileStore';
import { Proposals } from '../proposals';
import { FILE_TOOLS, LIMITS, parseToolPath, type FileToolContext } from './fileTools';
import { ToolRegistry, ToolRegistryError } from './toolRegistry';
import type { ToolCall } from './types';

let base: string;
let ws: string;
let src: string;
let outside: string;
let finishProblems: string[];
const registry = new ToolRegistry(FILE_TOOLS);

function ctx(over: Partial<FileToolContext> = {}): FileToolContext {
  return { workspace: ws, source: src, sourceExcludes: ['config/prod.yml'], signal: new AbortController().signal, finish: async () => finishProblems, ...over };
}

let n = 0;
async function call(name: string, args: unknown, c: FileToolContext = ctx(), argsError?: string) {
  const tc: ToolCall = { id: `c${++n}`, name, args, ...(argsError ? { argsError } : {}) };
  return registry.run(tc, c);
}

async function put(abs: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-tools-')));
  ws = path.join(base, 'apps', 'demo', '.jobs', 'job1');
  src = path.join(base, 'apps', 'demo', 'source');
  outside = path.join(base, 'outside');
  finishProblems = [];
  await put(path.join(ws, 'inputs', 'release-notes.md'), '# Release 2.4\nLogin fixed\nPayments: new LIMIT (a.b*)\n');
  await put(path.join(ws, 'inputs', 'docs', 'Secrets.md'), 'not a secret, an input doc named Secrets\n');
  await fs.mkdir(path.join(ws, 'out'), { recursive: true });
  await put(path.join(src, 'src', 'app.ts'), 'export const login = () => "LIMIT";\n');
  await put(path.join(src, '.env'), 'TOKEN=abc');
  await put(path.join(src, 'deploy', 'Accounts.YAML'), 'user: x');
  await put(path.join(src, 'CLAUDE.md'), 'agent config');
  await put(path.join(src, '.claude', 'settings.json'), '{}');
  await put(path.join(src, 'config', 'prod.yml'), 'LIMIT: prod');
  await put(path.join(src, 'keys', 'Server.PEM'), 'LIMIT key');
  await put(path.join(outside, 'secret.txt'), 'LIMIT outside');
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe('parseToolPath', () => {
  it('accepts root-relative paths, backslashes and a trailing slash', () => {
    expect(parseToolPath('inputs/a.md', ['inputs', 'out'])).toEqual({ root: 'inputs', rest: ['a.md'] });
    expect(parseToolPath('out\\sub\\b.json', ['out'])).toEqual({ root: 'out', rest: ['sub', 'b.json'] });
    expect(parseToolPath('inputs/', ['inputs'])).toEqual({ root: 'inputs', rest: [] });
    expect(parseToolPath('inputs/./a.md', ['inputs'])).toEqual({ root: 'inputs', rest: ['a.md'] });
  });

  it('refuses absolute paths, "..", ":", 8.3 names, control characters, other roots and empty parts', () => {
    for (const bad of ['/etc/passwd', 'C:/x', 'inputs/../out/x', 'inputs/a.md:stream', 'inputs/PROGRA~1/x', 'inputs/a\u0000', 'home/x', 'inputs//a', '', 'x'.repeat(600)]) {
      expect(() => parseToolPath(bad, ['inputs', 'out']), bad).toThrow();
    }
    expect(() => parseToolPath(42, ['inputs'])).toThrow('empty');
  });
});

describe('list_files', () => {
  it('lists recursively with sizes and hides denied source files', async () => {
    expect((await call('list_files', { dir: 'inputs' })).text).toBe(
      ['inputs/docs/', 'inputs/release-notes.md (53 bytes)', 'inputs/docs/Secrets.md (41 bytes)'].join('\n'),
    );
    const s = (await call('list_files', { dir: 'source' })).text;
    expect(s).toContain('source/src/app.ts');
    for (const hidden of ['.env', 'Accounts.YAML', 'CLAUDE.md', '.claude', 'prod.yml', 'Server.PEM']) expect(s, hidden).not.toContain(hidden);
  });

  it('refuses to list a denied folder of source/', async () => {
    expect(await call('list_files', { dir: 'source/.claude' })).toEqual({ text: 'source/.claude is not available to the AI.', isError: true });
    expect((await call('list_files', { dir: 'source/.CLAUDE/' })).isError).toBe(true);
  });

  it('does not follow linked folders, reports empty folders and refuses files and missing source', async () => {
    await fs.symlink(outside, path.join(ws, 'inputs', 'link'));
    expect((await call('list_files', { dir: 'inputs' })).text).not.toContain('secret.txt');
    expect(await call('list_files', { dir: 'out' })).toEqual({ text: 'out/ is empty.', isError: false });
    expect((await call('list_files', { dir: 'inputs/release-notes.md' })).isError).toBe(true);
    const r = await call('list_files', { dir: 'source' }, ctx({ source: null }));
    expect(r).toEqual({ text: 'The path must start with inputs/ or out/.', isError: true });
  });

  it('stops at the entry limit', async () => {
    for (let i = 0; i < LIMITS.listEntries + 5; i++) await fs.writeFile(path.join(ws, 'out', `f${String(i).padStart(4, '0')}.txt`), '');
    const lines = (await call('list_files', { dir: 'out' })).text.split('\n');
    expect(lines).toHaveLength(LIMITS.listEntries + 1);
    expect(lines.at(-1)).toMatch(/stopped at 2000 entries/);
  });
});

describe('read_file', () => {
  it('reads a whole file, and in parts with offset and limit', async () => {
    expect(await call('read_file', { path: 'inputs/release-notes.md' })).toEqual({ text: '# Release 2.4\nLogin fixed\nPayments: new LIMIT (a.b*)', isError: false });
    expect((await call('read_file', { path: 'inputs/release-notes.md', offset: 2, limit: 1 })).text).toBe(
      '[inputs/release-notes.md: lines 2–2 of 3; call again with offset 3]\nLogin fixed',
    );
    expect((await call('read_file', { path: 'inputs/release-notes.md', offset: 9 })).isError).toBe(true);
  });

  it('caps one read at 200 KB and says where to continue', async () => {
    const line = 'x'.repeat(1000);
    await put(path.join(ws, 'inputs', 'big.txt'), Array.from({ length: 300 }, () => line).join('\n'));
    const r = await call('read_file', { path: 'inputs/big.txt' });
    expect(r.text.startsWith('[inputs/big.txt: lines 1–204 of 300; call again with offset 205]')).toBe(true);
    await put(path.join(ws, 'inputs', 'oneline.txt'), 'y'.repeat(LIMITS.readBytes + 10));
    expect((await call('read_file', { path: 'inputs/oneline.txt' })).text).toMatch(/^\[inputs\/oneline.txt: lines 1–1 of 1; line 1 is longer than 200 KB and was cut\]\ny{204800}$/);
  });

  it('refuses binary files, folders, links leading out, missing files and denied source files', async () => {
    await put(path.join(ws, 'inputs', 'img.png'), Buffer.from([0x89, 0x50, 0, 1]));
    expect((await call('read_file', { path: 'inputs/img.png' })).text).toMatch(/binary/);
    expect((await call('read_file', { path: 'inputs/docs' })).text).toMatch(/not a file/);
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(ws, 'inputs', 'escape.txt'));
    expect(await call('read_file', { path: 'inputs/escape.txt' })).toEqual({ text: 'The path leads outside its folder (link).', isError: true });
    expect((await call('read_file', { path: 'inputs/missing.md' })).text).toBe('inputs/missing.md does not exist.');
    for (const p of ['source/.env', 'source/deploy/accounts.yaml', 'source/CLAUDE.md', 'source/.claude/settings.json', 'source/config/prod.yml', 'source/keys/server.pem']) {
      const r = await call('read_file', { path: p });
      expect(r.isError, p).toBe(true);
      expect(r.text, p).not.toMatch(/TOKEN|LIMIT|agent config/);
    }
    expect((await call('read_file', { path: 'inputs/docs/Secrets.md' })).isError).toBe(false);
    expect((await call('read_file', { path: 'source/src/app.ts' })).text).toContain('login');
  });

  it('refuses a link inside source/ that points at a denied file', async () => {
    await fs.symlink(path.join(src, '.env'), path.join(src, 'src', 'env-copy.txt'));
    expect((await call('read_file', { path: 'source/src/env-copy.txt' })).isError).toBe(true);
  });
});

describe('search_files', () => {
  it('finds literal text ignoring case, with file and line', async () => {
    expect((await call('search_files', { text: 'limit (A.B*)' })).text).toBe('inputs/release-notes.md:3: Payments: new LIMIT (a.b*)');
    expect((await call('search_files', { text: 'nothing-here' })).text).toBe('No line contains "nothing-here".');
    expect((await call('search_files', { text: '  ' })).isError).toBe(true);
  });

  it('never searches denied source files or linked folders', async () => {
    await fs.symlink(outside, path.join(src, 'linked'));
    const r = (await call('search_files', { text: 'limit', dir: 'source' })).text;
    expect(r).toBe('source/src/app.ts:1: export const login = () => "LIMIT";');
  });

  it('skips binary files and files over 1 MB, and stops at 200 matches', async () => {
    await put(path.join(ws, 'inputs', 'bin.dat'), Buffer.concat([Buffer.from('LIMIT'), Buffer.from([0])]));
    await put(path.join(ws, 'inputs', 'huge.txt'), `LIMIT\n${'z'.repeat(LIMITS.searchFileMax)}`);
    const r = (await call('search_files', { text: 'limit' })).text;
    expect(r).toBe('inputs/release-notes.md:3: Payments: new LIMIT (a.b*)\n[1 file(s) larger than 1 MB not searched; read them in parts]');
    await put(path.join(ws, 'inputs', 'many.txt'), Array.from({ length: 300 }, (_, i) => `hit ${i}`).join('\n'));
    const many = (await call('search_files', { text: 'hit', dir: 'inputs/many.txt' })).text.split('\n');
    expect(many).toHaveLength(LIMITS.searchMatches + 1);
    expect(many.at(-1)).toMatch(/stopped at 200 matches/);
  });
});

describe('write_file', () => {
  it('creates folders, replaces, and appends', async () => {
    expect(await call('write_file', { path: 'out/cases/a.json', text: '[1,' })).toEqual({ text: 'Wrote out/cases/a.json (3 bytes).', isError: false });
    expect(await call('write_file', { path: 'out/cases/a.json', text: '2]', append: true })).toEqual({ text: 'Appended to out/cases/a.json (5 bytes).', isError: false });
    expect(await fs.readFile(path.join(ws, 'out', 'cases', 'a.json'), 'utf8')).toBe('[1,2]');
    await call('write_file', { path: 'out/cases/a.json', text: 'new' });
    expect(await fs.readFile(path.join(ws, 'out', 'cases', 'a.json'), 'utf8')).toBe('new');
  });

  it('writes only under out/ with plain names, depth and size limits', async () => {
    const refused = [
      { path: 'inputs/x.md', text: 'x' },
      { path: 'source/x.ts', text: 'x' },
      { path: 'out/', text: 'x' },
      { path: 'out/.hidden', text: 'x' },
      { path: 'out/con.txt', text: 'x' },
      { path: 'out/proposal.json', text: 'x' },
      { path: 'out/a/b/c/d/e.txt', text: 'x' },
      { path: 'out/big.txt', text: 'b'.repeat(LIMITS.writeFileMax + 1) },
    ];
    for (const a of refused) expect((await call('write_file', a)).isError, a.path).toBe(true);
    expect((await call('write_file', { path: 'out/a/b/c/ok.txt', text: 'x' })).isError).toBe(false);
    await call('write_file', { path: 'out/grow.txt', text: 'g'.repeat(LIMITS.writeFileMax) });
    expect((await call('write_file', { path: 'out/grow.txt', text: 'g', append: true })).text).toBe('out/grow.txt would be larger than 1 MB.');
    expect(await fs.readdir(path.join(ws, 'inputs'))).toEqual(['docs', 'release-notes.md']);
  });

  it('never writes through a linked folder or a linked file', async () => {
    await fs.symlink(outside, path.join(ws, 'out', 'linkdir'));
    expect(await call('write_file', { path: 'out/linkdir/x.txt', text: 'x' })).toEqual({ text: 'out/linkdir is not a folder.', isError: true });
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(ws, 'out', 'linkfile.txt'));
    expect((await call('write_file', { path: 'out/linkfile.txt', text: 'overwritten' })).isError).toBe(true);
    expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('LIMIT outside');
    expect(await fs.readdir(outside)).toEqual(['secret.txt']);
  });

  it('writes what collectOut accepts (same name and depth rules)', async () => {
    await call('write_file', { path: 'out/a/b/c/deep.json', text: '{}' });
    await call('write_file', { path: 'out/Test cases (v2).md', text: '# x' });
    const store = new FileStore(base);
    const files = await new Proposals(() => store).collectOut('apps/demo/.jobs/job1');
    expect(files.map((f) => f.path).sort()).toEqual(['Test cases (v2).md', 'a/b/c/deep.json']);
  });
});

describe('finish', () => {
  it('answers accepted or lists the problems', async () => {
    expect(await call('finish', {})).toEqual({ text: 'accepted', isError: false, finished: true });
    finishProblems = Array.from({ length: 22 }, (_, i) => `problem ${i}`);
    const r = await call('finish', {});
    expect(r.isError).toBe(true);
    expect(r.finished).toBeUndefined();
    expect(r.text.split('\n')).toHaveLength(22);
    expect(r.text).toMatch(/… and 2 more$/);
  });
});

describe('ToolRegistry', () => {
  it('offers the five tools with portable definitions', () => {
    expect(registry.specs().map((s) => s.name)).toEqual(['list_files', 'read_file', 'search_files', 'write_file', 'finish']);
  });

  it('refuses unknown tools, unparsed arguments and arguments outside the schema, without running anything', async () => {
    expect(await call('delete_file', { path: 'out/x' })).toMatchObject({ isError: true, invalid: true });
    expect((await call('read_file', { path: 'inputs/missing.md' })).invalid).toBeUndefined();
    expect((await call('write_file', undefined, ctx(), 'arguments are not valid JSON')).text).toMatch(/^The call was not run: arguments are not valid JSON/);
    expect((await call('write_file', { path: 'out/x.txt', text: 'x', mode: 'force' })).text).toMatch(/must NOT have additional properties/);
    expect((await call('read_file', { path: 7 })).text).toMatch(/must be string/);
    expect((await call('read_file', {})).text).toMatch(/must have required property 'path'/);
    expect(await fs.readdir(path.join(ws, 'out'))).toEqual([]);
  });

  it('returns a tool failure without absolute paths, and propagates an abort', async () => {
    const failing = new ToolRegistry([
      {
        spec: { name: 'boom', description: 'fails', parameters: { type: 'object', properties: {} } },
        run: async () => {
          throw Object.assign(new Error(`EACCES: permission denied, open '${base}/x'`), { code: 'EACCES' });
        },
      },
    ]);
    expect(await failing.run({ id: '1', name: 'boom', args: {} }, ctx())).toEqual({ text: 'boom failed (EACCES).', isError: true });
    const ac = new AbortController();
    ac.abort();
    await expect(registry.run({ id: '2', name: 'list_files', args: { dir: 'inputs' } }, ctx({ signal: ac.signal }))).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses non-portable definitions and duplicates when built', () => {
    const bad = { spec: { name: 'bad', description: 'x', parameters: { type: 'object', properties: { a: { type: 'string', format: 'uri' } } } }, run: async () => ({ text: '', isError: false }) };
    expect(() => new ToolRegistry([bad as never])).toThrow(ToolRegistryError);
    expect(() => new ToolRegistry([FILE_TOOLS[0]!, FILE_TOOLS[0]!])).toThrow(/duplicate/);
  });
});
