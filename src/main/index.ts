// Main process entry (design §3.6 Electron baseline).
import { app, BrowserWindow, session } from 'electron';
import path from 'node:path';
import { handleAppProtocol, registerAppScheme } from './appProtocol';
import { DataFolderService } from './core/dataFolder/dataFolder';
import { DataFolderGate } from './core/dataFolder/dataFolderGate';
import { pickFolder, registerIpc } from './ipc';
import { APP_ORIGIN, hasDebuggerSwitch, isPermissionAllowed, isTrustedRendererUrl } from './security/policy';

// Dev server origin is trusted only in unpackaged development runs (electron-vite sets the variable).
const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined;
const devOrigin = devUrl ? new URL(devUrl).origin : undefined;

// Packaged builds refuse Chromium debugger switches (no fuse covers them).
if (app.isPackaged && hasDebuggerSwitch((name) => app.commandLine.hasSwitch(name))) {
  app.exit(1);
}

registerAppScheme();

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    title: 'QA Workbench',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => (mainWindow = null));
  void mainWindow.loadURL(devUrl ?? `${APP_ORIGIN}/index.html`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  // Every web contents: no new windows, no navigation away from the app, no <webview>.
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const guard = (e: { preventDefault: () => void }, url: string): void => {
      if (!isTrustedRendererUrl(url, devOrigin)) e.preventDefault();
    };
    contents.on('will-navigate', guard);
    contents.on('will-redirect', guard);
    contents.on('will-attach-webview', (e) => e.preventDefault());
  });

  void app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(isPermissionAllowed(permission)));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => isPermissionAllowed(permission));
    handleAppProtocol(path.join(__dirname, '../renderer'));
    // The data folder must stay outside the app: the install folder when packaged, the repository in development.
    const appDir = app.isPackaged ? path.dirname(app.getAppPath()) : app.getAppPath();
    const dataFolder = new DataFolderService({ platform: process.platform, home: app.getPath('home'), env: process.env, userData: app.getPath('userData'), appDir });
    registerIpc(devOrigin, { dataFolder: new DataFolderGate(dataFolder, pickFolder) });
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
