// Electron hardening (C-12a, design §3.6, FRS §23 "new windows and navigation denied, permission
// requests denied"). Applied to every web contents and every session the app creates, so a later
// view (e.g. the trace viewer in its own partition) starts locked down too.
// - Web contents: no window.open / target=_blank, no navigation or redirect away from the app (main
//   frame and subframes), no <webview>, no Bluetooth device picker.
// - Sessions: permission requests and checks denied except notifications from the app's own origin;
//   device permissions (HID, serial, USB) and device pickers denied; screen capture denied; downloads
//   cancelled (the renderer never downloads; the main process fetches what it needs itself).
import type { Session, WebContents } from 'electron';
import { isPermissionAllowed, isTrustedRendererUrl } from './policy';

/** A refused action, reported for logging (origins only, never paths or queries). */
export type HardeningEvent = { kind: 'window-open' | 'navigation' | 'webview' | 'permission' | 'device' | 'display-media' | 'download'; detail: string };

export interface HardeningOptions {
  devOrigin?: string;
  onBlocked?: (e: HardeningEvent) => void;
}

const safeDetail = (url: string): string => {
  // Origin only: paths and queries can carry tokens.
  try {
    const u = new URL(url);
    return u.origin === 'null' ? `${u.protocol}` : u.origin;
  } catch {
    return 'invalid URL';
  }
};

export function hardenWebContents(contents: WebContents, o: HardeningOptions = {}): void {
  const blocked = (e: HardeningEvent) => o.onBlocked?.(e);
  contents.setWindowOpenHandler(({ url }) => {
    blocked({ kind: 'window-open', detail: safeDetail(url) });
    return { action: 'deny' };
  });
  const guardNav = (e: { preventDefault: () => void }, url: string): void => {
    if (isTrustedRendererUrl(url, o.devOrigin)) return;
    e.preventDefault();
    blocked({ kind: 'navigation', detail: safeDetail(url) });
  };
  contents.on('will-navigate', (e) => guardNav(e, e.url));
  contents.on('will-redirect', (e) => guardNav(e, e.url));
  // Subframes too (will-navigate covers the main frame only).
  contents.on('will-frame-navigate', (e) => guardNav(e, e.url));
  contents.on('will-attach-webview', (e) => {
    e.preventDefault();
    blocked({ kind: 'webview', detail: 'webview' });
  });
  contents.on('select-bluetooth-device', (e, _devices, callback) => {
    e.preventDefault();
    callback('');
    blocked({ kind: 'device', detail: 'bluetooth' });
  });
}

const hardened = new WeakSet<Session>();

export function hardenSession(ses: Session, o: HardeningOptions = {}): void {
  if (hardened.has(ses)) return;
  hardened.add(ses);
  const blocked = (e: HardeningEvent) => o.onBlocked?.(e);
  const allowed = (permission: string, url: string | undefined) => isPermissionAllowed(permission) && isTrustedRendererUrl(url, o.devOrigin);

  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const ok = allowed(permission, details.requestingUrl);
    if (!ok) blocked({ kind: 'permission', detail: permission });
    callback(ok);
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => allowed(permission, requestingOrigin));
  ses.setDevicePermissionHandler(() => false);
  ses.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }));
  ses.setDisplayMediaRequestHandler((_request, callback) => {
    blocked({ kind: 'display-media', detail: 'screen capture' });
    callback(null);
  });
  ses.on('select-hid-device', (e, _details, callback) => {
    e.preventDefault();
    callback(null);
    blocked({ kind: 'device', detail: 'hid' });
  });
  ses.on('select-serial-port', (e, _ports, _wc, callback) => {
    e.preventDefault();
    callback('');
    blocked({ kind: 'device', detail: 'serial' });
  });
  ses.on('select-usb-device', (e, _details, callback) => {
    e.preventDefault();
    callback();
    blocked({ kind: 'device', detail: 'usb' });
  });
  ses.on('will-download', (e, item) => {
    e.preventDefault();
    blocked({ kind: 'download', detail: safeDetail(item.getURL()) });
  });
}
