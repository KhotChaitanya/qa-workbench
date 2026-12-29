// File tools of the agent engine (design §3.5): list_files, read_file,
// search_files, write_file and finish.
//
// The model can reach only the job workspace's inputs/ and out/ and, for
// knowledge tasks, the project's source/ checkout. Every path is checked
// lexically (relative only; no "..", ":" or 8.3 short names) and then on its
// realpath against the realpath of its root, so a symlink cannot lead out.
// Inside source/, the project's exclusions plus the secret and agent-
// configuration denylist are matched case-insensitively on the real relative
// path. Only write_file writes, and only under out/.

import { constants as fsConstants } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { resolveRelative } from '../../../security/policy';
import { DEFAULT_EXCLUDES, effectiveExcludes, excludeMatcher } from '../../../../shared/sourceExcludes';
import { MAX_OUT_DEPTH, isPlainOutName } from '../proposals';
import type { ToolSpec } from './types';

export type RootName = 'inputs' | 'out' | 'source';

export interface FileToolContext {
  /** Absolute path of the job workspace (holds inputs/ and out/). */
  workspace: string;
  /** Absolute path of the project's source/ checkout; null when the task type has no source access. */
  source: string | null;
  /** The project's editable source exclusions (Settings); the fixed ones are always added. */
  sourceExcludes: readonly string[];
  signal: AbortSignal;
  /** collectOut + the task type's validateOut: problems, or [] when accepted. */
  finish: () => Promise<string[]>;
}

export interface ToolOutcome {
  text: string;
  isError: boolean;
  /** Set by finish() when the output was accepted. */
  finished?: boolean;
  /** Set by the registry when the call itself was wrong (unknown tool, bad JSON, schema): counts as a strike. */
  invalid?: boolean;
}

export interface FileTool {
  spec: ToolSpec;
  run(args: Record<string, unknown>, ctx: FileToolContext): Promise<ToolOutcome>;
}

export const LIMITS = {
  listEntries: 2_000,
  readBytes: 200 * 1024,
  readFileMax: 16 * 1024 * 1024,
  searchMatches: 200,
  searchFiles: 5_000,
  searchFileMax: 1024 * 1024,
  writeFileMax: 1024 * 1024,
  pathLength: 512,
  lineShown: 200,
} as const;

/**
 * Never readable inside source/ (§3.5), even when the QA removed them from the
 * project's exclusion list: the default secret patterns and data-folder files.
 * The fixed agent-configuration patterns come with effectiveExcludes.
 */
export const SOURCE_DENY = [...DEFAULT_EXCLUDES, 'accounts.yaml', '.approvals/', 'runs/'];

const matchers = new WeakMap<FileToolContext, (rel: string) => string | null>();

/** The denylist matcher for a root: source/ only; inputs/ and out/ hold app-made copies and AI output. */
function deniedIn(root: RootName, ctx: FileToolContext): (rel: string) => string | null {
  if (root !== 'source') return () => null;
  let m = matchers.get(ctx);
  if (!m) {
    m = excludeMatcher(effectiveExcludes([...ctx.sourceExcludes, ...SOURCE_DENY]), true);
    matchers.set(ctx, m);
  }
  return m;
}

export class ToolPathError extends Error {}

function fail(message: string): never {
  throw new ToolPathError(message);
}

function rootPath(name: RootName, ctx: FileToolContext): string {
  if (name === 'source') {
    if (!ctx.source) fail('source/ is not available to this task.');
    return ctx.source;
  }
  return path.join(ctx.workspace, name);
}

/** Splits and checks a tool path ("inputs/a.md"); returns its root and the segments below it. */
export function parseToolPath(raw: unknown, allowed: readonly RootName[]): { root: RootName; rest: string[] } {
  if (typeof raw !== 'string' || raw.length === 0) fail('The path is empty.');
  if (raw.length > LIMITS.pathLength) fail(`The path is longer than ${LIMITS.pathLength} characters.`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) fail('The path contains control characters.');
  const norm = raw.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) fail('Use a path relative to the workspace, such as inputs/notes.md.');
  let parts = norm.split('/');
  if (parts.length > 1 && parts[parts.length - 1] === '') parts = parts.slice(0, -1); // "inputs/" names the folder
  parts = parts.filter((p) => p !== '.');
  for (const p of parts) {
    if (p === '' || p === '..') fail('The path may not contain empty or ".." parts.');
    if (p.includes(':')) fail('The path may not contain ":".');
    if (/~\d/.test(p)) fail('The path may not contain short names like "NAME~1".');
  }
  const [first, ...rest] = parts;
  if (!first || !(allowed as readonly string[]).includes(first)) fail(`The path must start with ${allowed.map((a) => `${a}/`).join(' or ')}.`);
  return { root: first as RootName, rest };
}

/**
 * Applies a matcher to a real relative path. The matcher reads the last part
 * as a file name, so a folder is also tested with a child part: folder-only
 * patterns such as ".claude/" then match the folder itself.
 */
function isDenied(match: (rel: string) => string | null, rel: string, isDir: boolean): boolean {
  if (rel === '') return false;
  return match(rel) !== null || (isDir && match(`${rel}/\u0000`) !== null);
}

async function realRoot(name: RootName, ctx: FileToolContext): Promise<string> {
  try {
    return await fsp.realpath(rootPath(name, ctx));
  } catch {
    fail(`${name}/ does not exist.`);
  }
}

function insideReal(rootReal: string, real: string): string | null {
  const rel = path.relative(rootReal, real);
  if (rel === '') return '';
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/**
 * Resolves an existing path for reading: lexical containment, realpath inside
 * the root's realpath, not denylisted. Returns the real absolute path and its
 * real path relative to the root.
 */
export async function resolveExisting(raw: unknown, allowed: readonly RootName[], ctx: FileToolContext): Promise<{ abs: string; rel: string; root: RootName; shown: string }> {
  const { root, rest } = parseToolPath(raw, allowed);
  const rootReal = await realRoot(root, ctx);
  const lexical = rest.length === 0 ? rootReal : resolveRelative(rootReal, rest.join('/'));
  if (!lexical) fail('The path leaves its folder.');
  let real: string;
  try {
    real = await fsp.realpath(lexical);
  } catch {
    fail(`${[root, ...rest].join('/')} does not exist.`);
  }
  const rel = insideReal(rootReal, real);
  if (rel === null) fail('The path leads outside its folder (link).');
  const isDir = (await fsp.stat(real).catch(() => null))?.isDirectory() ?? false;
  if (isDenied(deniedIn(root, ctx), rel, isDir)) fail(`${[root, ...rest].join('/')} is not available to the AI.`);
  return { abs: real, rel, root, shown: rel === '' ? `${root}/` : `${root}/${rel}` };
}

async function yieldToLoop(signal: AbortSignal): Promise<void> {
  await new Promise<void>((r) => setImmediate(r));
  if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function int(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
}

// ---- Walk ------------------------------------------------------------------

interface Entry {
  shown: string;
  abs: string;
  isDir: boolean;
  size: number;
}

/** Plain files and folders under a resolved folder; links and denylisted names are skipped, never followed. */
async function* walk(rootReal: string, root: RootName, startAbs: string, ctx: FileToolContext): AsyncGenerator<Entry> {
  const denied = deniedIn(root, ctx);
  const stack = [startAbs];
  let n = 0;
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    const ents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const dirs: string[] = [];
    for (const e of ents) {
      if (++n % 200 === 0) await yieldToLoop(ctx.signal);
      const abs = path.join(dir, e.name);
      const rel = insideReal(rootReal, abs);
      if (rel === null || isDenied(denied, rel, e.isDirectory())) continue;
      if (e.isDirectory()) {
        dirs.push(abs);
        yield { shown: `${root}/${rel}/`, abs, isDir: true, size: 0 };
      } else if (e.isFile()) {
        const st = await fsp.lstat(abs).catch(() => null);
        if (st?.isFile()) yield { shown: `${root}/${rel}`, abs, isDir: false, size: st.size };
      }
    }
    stack.push(...dirs.reverse());
  }
}

// ---- Tools -----------------------------------------------------------------

function readable(ctx: FileToolContext): RootName[] {
  return ctx.source ? ['inputs', 'out', 'source'] : ['inputs', 'out'];
}

const listFiles: FileTool = {
  spec: {
    name: 'list_files',
    description: 'List files and folders under inputs/, out/ (and source/ when available), recursively, with sizes.',
    parameters: {
      type: 'object',
      properties: { dir: { type: 'string', description: 'Folder to list, e.g. "inputs" or "inputs/docs".', maxLength: LIMITS.pathLength } },
      required: ['dir'],
    },
  },
  async run(args, ctx) {
    const target = await resolveExisting(args.dir, readable(ctx), ctx);
    const st = await fsp.stat(target.abs);
    if (!st.isDirectory()) return { text: `${target.shown} is a file, not a folder.`, isError: true };
    const rootReal = await realRoot(target.root, ctx);
    const lines: string[] = [];
    let more = false;
    for await (const e of walk(rootReal, target.root, target.abs, ctx)) {
      if (lines.length >= LIMITS.listEntries) {
        more = true;
        break;
      }
      lines.push(e.isDir ? e.shown : `${e.shown} (${e.size} bytes)`);
    }
    if (lines.length === 0) return { text: `${target.shown} is empty.`, isError: false };
    if (more) lines.push(`[stopped at ${LIMITS.listEntries} entries; list a sub-folder]`);
    return { text: lines.join('\n'), isError: false };
  },
};

const readFile: FileTool = {
  spec: {
    name: 'read_file',
    description: 'Read a text file. Large files come in parts: use offset (first line, from 1) and limit (number of lines).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, e.g. "inputs/release-notes.md".', maxLength: LIMITS.pathLength },
        offset: { type: 'integer', description: 'First line to return, counted from 1.', maximum: 10_000_000 },
        limit: { type: 'integer', description: 'Number of lines to return.', maximum: 10_000_000 },
      },
      required: ['path'],
    },
  },
  async run(args, ctx) {
    const target = await resolveExisting(args.path, readable(ctx), ctx);
    const st = await fsp.stat(target.abs);
    if (!st.isFile()) return { text: `${target.shown} is not a file.`, isError: true };
    if (st.size > LIMITS.readFileMax) return { text: `${target.shown} is larger than 16 MB and cannot be read.`, isError: true };
    const buf = await fsp.readFile(target.abs);
    if (isBinary(buf)) return { text: `${target.shown} is a binary file and cannot be read as text.`, isError: true };
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop(); // a final newline ends the last line
    const total = lines.length;
    const offset = Math.max(1, int(args.offset) ?? 1);
    if (offset > total) return { text: `${target.shown} has ${total} lines; offset ${offset} is past the end.`, isError: true };
    const want = int(args.limit);
    const end = want !== undefined && want > 0 ? Math.min(total, offset - 1 + want) : total;
    let text = '';
    let last = offset - 1;
    let cut = false;
    for (let i = offset - 1; i < end; i++) {
      const next = `${text}${i > offset - 1 ? '\n' : ''}${lines[i]}`;
      if (Buffer.byteLength(next, 'utf8') > LIMITS.readBytes) {
        if (i === offset - 1) {
          text = Buffer.from(lines[i] as string, 'utf8').subarray(0, LIMITS.readBytes).toString('utf8');
          last = i + 1;
          cut = true;
        }
        break;
      }
      text = next;
      last = i + 1;
    }
    if (offset === 1 && last === total && !cut) return { text, isError: false };
    const cutNote = cut ? `; line ${last} is longer than 200 KB and was cut` : '';
    const note = `${cutNote}${last < total ? `; call again with offset ${last + 1}` : ''}`;
    return { text: `[${target.shown}: lines ${offset}–${last} of ${total}${note}]\n${text}`, isError: false };
  },
};

const searchFiles: FileTool = {
  spec: {
    name: 'search_files',
    description: 'Find lines containing a literal text (not a pattern), ignoring case, in text files under a folder.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to find (literal, case-insensitive).', maxLength: 200 },
        dir: { type: 'string', description: 'Folder to search; default "inputs".', maxLength: LIMITS.pathLength },
      },
      required: ['text'],
    },
  },
  async run(args, ctx) {
    const needle = (str(args.text) ?? '').toLowerCase();
    if (needle.trim() === '') return { text: 'The search text is empty.', isError: true };
    const target = await resolveExisting(str(args.dir) ?? 'inputs', readable(ctx), ctx);
    const st = await fsp.stat(target.abs);
    const rootReal = await realRoot(target.root, ctx);
    const files: Entry[] = [];
    if (st.isFile()) files.push({ shown: target.shown, abs: target.abs, isDir: false, size: st.size });
    else for await (const e of walk(rootReal, target.root, target.abs, ctx)) if (!e.isDir) files.push(e);
    const out: string[] = [];
    let scanned = 0;
    let skipped = 0;
    let stopped = '';
    for (const f of files) {
      if (scanned >= LIMITS.searchFiles) {
        stopped = `[stopped after ${LIMITS.searchFiles} files; search a sub-folder]`;
        break;
      }
      await yieldToLoop(ctx.signal);
      if (f.size > LIMITS.searchFileMax) {
        skipped++;
        continue;
      }
      scanned++;
      const buf = await fsp.readFile(f.abs).catch(() => null);
      if (!buf || isBinary(buf)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string;
        if (!line.toLowerCase().includes(needle)) continue;
        const shown = line.length > LIMITS.lineShown ? `${line.slice(0, LIMITS.lineShown)}…` : line;
        out.push(`${f.shown}:${i + 1}: ${shown.trim()}`);
        if (out.length >= LIMITS.searchMatches) {
          stopped = `[stopped at ${LIMITS.searchMatches} matches; search with a longer text or a sub-folder]`;
          break;
        }
      }
      if (stopped) break;
    }
    if (skipped > 0) out.push(`[${skipped} file(s) larger than 1 MB not searched; read them in parts]`);
    if (stopped) out.push(stopped);
    return { text: out.length === 0 ? `No line contains "${str(args.text)}".` : out.join('\n'), isError: false };
  },
};

/** Opens for writing without following a final symlink (O_NOFOLLOW where the OS has it). */
const NOFOLLOW = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

const writeFile: FileTool = {
  spec: {
    name: 'write_file',
    description:
      'Create or replace a file under out/. Set append to true to add to the end of an existing file, so a large file can be written in parts.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path under out/, e.g. "out/test-cases.json".', maxLength: LIMITS.pathLength },
        text: { type: 'string', description: 'File content (UTF-8 text).' },
        append: { type: 'boolean', description: 'Append instead of replacing.' },
      },
      required: ['path', 'text'],
    },
  },
  async run(args, ctx) {
    const { rest } = parseToolPath(args.path, ['out']);
    if (rest.length === 0) return { text: 'Give a file name under out/.', isError: true };
    if (rest.length > MAX_OUT_DEPTH) return { text: `out/ allows at most ${MAX_OUT_DEPTH - 1} folder levels.`, isError: true };
    const bad = rest.find((p) => !isPlainOutName(p));
    if (bad !== undefined) return { text: `"${bad}" is not a plain file or folder name (letters, digits, space . _ ( ) + -).`, isError: true };
    if (rest.length === 1 && rest[0]?.toLowerCase() === 'proposal.json') return { text: 'out/proposal.json is reserved for the app.', isError: true };
    const text = str(args.text) ?? '';
    const append = args.append === true;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > LIMITS.writeFileMax) return { text: 'One write may hold at most 1 MB.', isError: true };

    const rootReal = await realRoot('out', ctx);
    // Create the folders one by one, each checked on its realpath, so no linked folder is used.
    let dir = rootReal;
    for (const part of rest.slice(0, -1)) {
      const next = path.join(dir, part);
      const st = await fsp.lstat(next).catch(() => null);
      if (!st) await fsp.mkdir(next);
      else if (!st.isDirectory()) return { text: `out/${insideReal(rootReal, next)} is not a folder.`, isError: true };
      const real = await fsp.realpath(next);
      if (insideReal(rootReal, real) === null) return { text: 'The path leads outside out/ (link).', isError: true };
      dir = real;
    }
    const file = path.join(dir, rest[rest.length - 1] as string);
    const rel = insideReal(rootReal, file);
    if (rel === null || resolveRelative(rootReal, rel) === null) return { text: 'The path leaves out/.', isError: true };
    const existing = await fsp.lstat(file).catch(() => null);
    if (existing && !existing.isFile()) return { text: `out/${rel} exists and is not a plain file.`, isError: true };
    const size = append && existing ? existing.size + bytes : bytes;
    if (size > LIMITS.writeFileMax) return { text: `out/${rel} would be larger than 1 MB.`, isError: true };
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | (append ? fsConstants.O_APPEND : fsConstants.O_TRUNC) | NOFOLLOW;
    const fh = await fsp.open(file, flags, 0o644);
    try {
      await fh.writeFile(text, 'utf8');
    } finally {
      await fh.close();
    }
    return { text: `${append && existing ? 'Appended to' : 'Wrote'} out/${rel} (${size} bytes).`, isError: false };
  },
};

const finish: FileTool = {
  spec: {
    name: 'finish',
    description: 'Call when all output files are written. Checks out/ and answers "accepted" or lists the problems to fix.',
    parameters: { type: 'object', properties: {} },
  },
  async run(_args, ctx) {
    const problems = await ctx.finish();
    if (problems.length === 0) return { text: 'accepted', isError: false, finished: true };
    const shown = problems.slice(0, 20).map((p) => `- ${p}`);
    if (problems.length > 20) shown.push(`- … and ${problems.length - 20} more`);
    return { text: `Not accepted. Fix these problems in out/ and call finish again:\n${shown.join('\n')}`, isError: true };
  },
};

/** The v1 file tools (release delta / impact tasks), in the order they are offered. */
export const FILE_TOOLS: readonly FileTool[] = [listFiles, readFile, searchFiles, writeFile, finish];
