// Minimal ZIP reader for .xlsx packages (F1-03). No dependency: the central directory is parsed here
// and entries are inflated with Node's zlib. Built for untrusted files:
// - every inflate has a hard output cap (zlib maxOutputLength), so a zip bomb fails instead of
//   exhausting memory, whatever sizes the archive claims;
// - encrypted entries, ZIP64 archives and compression methods other than stored/deflate are refused;
// - offsets and lengths are bounds-checked against the buffer before use.
// Entries are only read into memory; nothing is ever extracted to disk (no Zip-Slip surface).
import { inflateRawSync } from 'node:zlib';

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

interface Entry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

const EOCD = 0x06054b50;
const CDIR = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRIES = 10_000;

export class ZipReader {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly buf: Buffer) {
    const eocd = this.findEocd();
    const count = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new ZipError('ZIP64 archives are not supported.');
    if (count > MAX_ENTRIES) throw new ZipError('The archive has too many entries.');
    if (cdOffset + cdSize > buf.length) throw new ZipError('The archive is damaged (central directory out of range).');
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      this.need(p, 46);
      if (buf.readUInt32LE(p) !== CDIR) throw new ZipError('The archive is damaged (bad central directory entry).');
      const flags = buf.readUInt16LE(p + 8);
      const method = buf.readUInt16LE(p + 10);
      const compressedSize = buf.readUInt32LE(p + 20);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      const localOffset = buf.readUInt32LE(p + 42);
      this.need(p + 46, nameLen);
      const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
      if (flags & 0x1) throw new ZipError('The file is encrypted (password-protected).');
      this.entries.set(name.replace(/^\/+/, ''), { name, method, compressedSize, localOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /** The entry's bytes, at most `maxBytes` once decompressed. */
  read(name: string, maxBytes: number): Buffer {
    const e = this.entries.get(name);
    if (!e) throw new ZipError(`Missing part "${name}".`);
    const b = this.buf;
    this.need(e.localOffset, 30);
    if (b.readUInt32LE(e.localOffset) !== LOCAL) throw new ZipError(`The archive is damaged (bad local header for "${name}").`);
    const start = e.localOffset + 30 + b.readUInt16LE(e.localOffset + 26) + b.readUInt16LE(e.localOffset + 28);
    this.need(start, e.compressedSize);
    const data = b.subarray(start, start + e.compressedSize);
    if (e.method === 0) {
      if (data.length > maxBytes) throw new ZipError(`"${name}" is larger than ${maxBytes} bytes.`);
      return data;
    }
    if (e.method !== 8) throw new ZipError(`"${name}" uses an unsupported compression method (${e.method}).`);
    try {
      return inflateRawSync(data, { maxOutputLength: maxBytes });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ERR_BUFFER_TOO_LARGE' || (err as Error).name === 'RangeError') throw new ZipError(`"${name}" is larger than ${maxBytes} bytes once unpacked.`);
      throw new ZipError(`"${name}" is damaged (${(err as Error).message}).`);
    }
  }

  private findEocd(): number {
    const b = this.buf;
    const min = Math.max(0, b.length - 22 - 0xffff);
    for (let i = b.length - 22; i >= min; i--) if (b.readUInt32LE(i) === EOCD) return i;
    throw new ZipError('Not a ZIP archive (or the file is damaged).');
  }

  private need(offset: number, len: number): void {
    if (offset < 0 || len < 0 || offset + len > this.buf.length) throw new ZipError('The archive is damaged (data out of range).');
  }
}
