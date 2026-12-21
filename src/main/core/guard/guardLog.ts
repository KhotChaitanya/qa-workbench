// guard.log (C-09b, design §3.3): one JSON line per guard decision for one scope, written by the guard
// worker into the run folder (`runs/<app>/<runId>/guard.log`) or the agent job folder. ClaudeAdapter
// watches it for Explore (design §3.10), and it is part of the run's evidence.
// - Only the host, the target port and the decision are written: never paths, queries or headers, so no
//   tokens or test data from URLs end up in the log.
// - Writes are queued in order; `close()` returns after everything is on disk, so the run record can be
//   written right after `stop()`.
// - Size cap (default 20 MB): after it, one `{"truncated":true}` line and nothing more; a long Explore
//   session cannot fill the data folder.
// - The file is opened before the scope starts listening, so a run never proxies without its log.
import { open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Decision } from './guardCore';

export interface GuardLogStatus {
  lines: number;
  truncated: boolean;
  /** First write error; later lines are dropped. */
  error?: string;
}

export class GuardLog {
  private queue: Promise<void> = Promise.resolve();
  private bytes = 0;
  private readonly status: GuardLogStatus = { lines: 0, truncated: false };

  private constructor(private readonly fh: FileHandle, private readonly maxBytes: number) {}

  /** Open (append) the log; the path must be absolute and its folder must exist. */
  static async open(file: string, maxBytes = 20 * 1024 * 1024): Promise<GuardLog> {
    if (!path.isAbsolute(file)) throw new Error('guard log path must be absolute');
    const fh = await open(file, 'a', 0o600);
    const log = new GuardLog(fh, maxBytes);
    log.bytes = (await fh.stat()).size;
    return log;
  }

  write(d: Decision): void {
    if (this.status.truncated || this.status.error) return;
    const entry = { ts: new Date(d.ts).toISOString(), scope: d.scope, port: d.port, testId: d.testId, host: d.host, targetPort: d.targetPort, kind: d.kind, decision: d.decision, reason: d.reason };
    let line = `${JSON.stringify(entry)}\n`;
    if (this.bytes + Buffer.byteLength(line) > this.maxBytes) {
      this.status.truncated = true;
      line = `${JSON.stringify({ ts: new Date(d.ts).toISOString(), scope: d.scope, truncated: true })}\n`;
    } else {
      this.status.lines++;
    }
    this.bytes += Buffer.byteLength(line);
    this.queue = this.queue.then(async () => {
      if (this.status.error) return;
      try {
        await this.fh.appendFile(line);
      } catch (e) {
        this.status.error = (e as Error).message;
      }
    });
  }

  /** Flush and close; returns what was written. */
  async close(): Promise<GuardLogStatus> {
    await this.queue;
    await this.fh.close().catch(() => undefined);
    return { ...this.status };
  }
}
