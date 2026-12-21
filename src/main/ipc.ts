// Typed IPC registration (design §3.6/§3.7): sender-frame origin check, then zod validation.
import { app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import Database from 'better-sqlite3';
import type { Channel } from '../shared/channels';
import { ipcSchemas, type IpcRequest, type IpcResponse } from '../shared/ipc';
import { isTrustedRendererUrl } from './security/policy';

type Handler<C extends Channel> = (req: IpcRequest<C>, event: IpcMainInvokeEvent) => Promise<IpcResponse<C>> | IpcResponse<C>;

export function handle<C extends Channel>(channel: C, devOrigin: string | undefined, fn: Handler<C>): void {
  ipcMain.handle(channel, async (event, payload: unknown) => {
    if (!isTrustedRendererUrl(event.senderFrame?.url, devOrigin)) throw new Error(`IPC ${channel}: untrusted sender`);
    const req = ipcSchemas[channel].request.parse(payload ?? {}) as IpcRequest<C>;
    return fn(req, event);
  });
}

export function registerIpc(devOrigin: string | undefined): void {
  handle('app.info', devOrigin, () => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron ?? 'unknown',
    packaged: app.isPackaged,
    sqlite: sqliteVersion(),
  }));
}

// P-04 proof that the native module loads in packaged builds. IndexService (C-05) replaces this.
function sqliteVersion(): string {
  const db = new Database(':memory:');
  try {
    return (db.prepare('select sqlite_version() as v').get() as { v: string }).v;
  } finally {
    db.close();
  }
}
