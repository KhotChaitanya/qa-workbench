// Job log files (C-06c, FRS §23): userData/logs/jobs/<type>.log, rotated at 10 MB to <type>.1.log.
// Lines arrive already masked by the JobRunner. Writes are serialised per file; a failing disk write
// is dropped (logging must never fail a job).
import * as fs from 'node:fs/promises';
import path from 'node:path';

const TYPE_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

export class JobLogFiles {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly sizes = new Map<string, number>();

  constructor(private readonly dir: string, private readonly maxBytes = 10 * 1024 * 1024) {}

  append(type: string, jobId: string, line: string, at = new Date()): Promise<void> {
    if (!TYPE_RE.test(type)) return Promise.resolve(); // job types are code-defined; refuse anything path-like
    const text = `${at.toISOString()} ${jobId.slice(0, 8)} ${line.replace(/[\r\n]+/g, ' ')}\n`;
    const prev = this.queues.get(type) ?? Promise.resolve();
    const next = prev.then(() => this.write(type, text)).catch(() => undefined);
    this.queues.set(type, next);
    return next;
  }

  /** Resolves when everything queued so far is on disk. */
  async flush(): Promise<void> {
    await Promise.all([...this.queues.values()]);
  }

  private async write(type: string, text: string): Promise<void> {
    const file = path.join(this.dir, `${type}.log`);
    let size = this.sizes.get(type);
    if (size === undefined) {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      size = await fs.stat(file).then((s) => s.size, () => 0);
    }
    const bytes = Buffer.byteLength(text);
    if (size > 0 && size + bytes > this.maxBytes) {
      await fs.rename(file, path.join(this.dir, `${type}.1.log`));
      size = 0;
    }
    await fs.appendFile(file, text, { mode: 0o600 });
    this.sizes.set(type, size + bytes);
  }
}
