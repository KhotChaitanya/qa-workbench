// Typed IPC registration (design §3.6/§3.7): sender-frame origin check, then zod validation.
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import Database from 'better-sqlite3';
import type { Channel } from '../shared/channels';
import { ipcSchemas, type IpcRequest, type IpcResponse } from '../shared/ipc';
import type { ApprovalService } from './core/approvals/approvalService';
import type { EditorSaves, ProjectQueue } from './core/approvals/projectQueue';
import type { DataFolderGate } from './core/dataFolder/dataFolderGate';
import type { IndexService } from './core/index/indexService';
import type { NotificationService } from './core/notifications/notificationService';
import type { RuntimeManager } from './core/runtime/runtimeManager';
import type { SecretStore } from './core/secrets/secretStore';
import { isTrustedRendererUrl } from './security/policy';

type Handler<C extends Channel> = (req: IpcRequest<C>, event: IpcMainInvokeEvent) => Promise<IpcResponse<C>> | IpcResponse<C>;

export function handle<C extends Channel>(channel: C, devOrigin: string | undefined, fn: Handler<C>): void {
  ipcMain.handle(channel, async (event, payload: unknown) => {
    if (!isTrustedRendererUrl(event.senderFrame?.url, devOrigin)) throw new Error(`IPC ${channel}: untrusted sender`);
    const req = ipcSchemas[channel].request.parse(payload ?? {}) as IpcRequest<C>;
    return fn(req, event);
  });
}

export interface Services {
  dataFolder: DataFolderGate;
  index: IndexService;
  /** No channel returns a secret value; feature tasks add write-only and status channels. */
  secrets: SecretStore;
  /** Approvals (C-08) and editor saves share this per-project queue. */
  projectQueue: ProjectQueue;
  editor: EditorSaves;
  approvals: ApprovalService;
  runtime: RuntimeManager;
  /** Submits the runtime.install job (C-10b); returns its job id. */
  startRuntimeInstall: () => string;
  notifications: NotificationService;
}

export function registerIpc(devOrigin: string | undefined, services: Services): void {
  handle('app.info', devOrigin, () => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron ?? 'unknown',
    packaged: app.isPackaged,
    sqlite: sqliteVersion(),
  }));
  handle('dataFolder.status', devOrigin, () => services.dataFolder.status());
  handle('dataFolder.choose', devOrigin, () => services.dataFolder.choose());
  handle('dataFolder.initialize', devOrigin, (req) => services.dataFolder.initialize(req.dataRoot, req.qaIdentity));
  handle('runtime.status', devOrigin, () => services.runtime.status());
  handle('runtime.install', devOrigin, () => ({ jobId: services.startRuntimeInstall() }));
  handle('notifications.list', devOrigin, () => ({ unread: services.notifications.unread(), items: services.notifications.list() }));
  handle('notifications.markRead', devOrigin, (req) => ({ unread: services.notifications.markRead(req.ids) }));
  handle('index.status', devOrigin, async () => {
    const s = services.index.status;
    const stats = s.state === 'not-open' ? null : await services.index.request({ op: 'stats' }).catch(() => null);
    const l = s.lastSync;
    return { state: s.state, error: s.error, stats, lastSync: l && { scanned: l.scanned, added: l.added, updated: l.updated, removed: l.removed, rebuilt: l.rebuilt, ms: l.ms } };
  });
}

/** System folder picker, attached to the window that asked. */
export async function pickFolder(defaultPath: string): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow();
  const opts: Electron.OpenDialogOptions = {
    title: 'Choose the QA Workbench data folder',
    defaultPath,
    buttonLabel: 'Use this folder',
    properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
  };
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || r.filePaths.length === 0 ? null : (r.filePaths[0] ?? null);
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
