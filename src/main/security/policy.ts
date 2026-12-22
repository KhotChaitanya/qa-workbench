// Pure security helpers (design §3.6). No Electron imports here, so they are unit-tested directly.
import path from 'node:path';

export const APP_SCHEME = 'app';
export const APP_HOST = 'qawb';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/** Strict CSP for the packaged renderer (served from app://). */
export const RENDERER_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * True when a URL belongs to the app's own renderer: app://qawb/..., or, only in development,
 * the exact dev-server origin. Used for IPC sender checks and navigation guards.
 */
export function isTrustedRendererUrl(url: string | undefined | null, devOrigin?: string): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === `${APP_SCHEME}:` && u.host === APP_HOST) return true;
  return devOrigin !== undefined && u.origin === devOrigin;
}

/** The parts of an IPC sender frame the check needs (Electron's WebFrameMain has both). */
export interface SenderFrame {
  url: string;
  parent: unknown;
}

/**
 * IPC sender check (design §3.6, C-12c): the app's own renderer, and only its top-level frame. A
 * subframe never talks to the main process, even one on the app origin; a destroyed frame (null) is
 * refused.
 */
export function isTrustedSender(frame: SenderFrame | null | undefined, devOrigin?: string): boolean {
  if (!frame) return false;
  if (frame.parent !== null) return false;
  return isTrustedRendererUrl(frame.url, devOrigin);
}

/**
 * Resolves a plain relative path inside root (no URL decoding). Returns null for anything that escapes
 * root (.., absolute after stripping leading separators, drive letters, NUL) or that names root itself.
 */
export function resolveRelative(root: string, relPath: string): string | null {
  if (relPath.includes('\0')) return null;
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, relPath.replace(/^[/\\]+/, ''));
  const rel = path.relative(rootAbs, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

/** Same as resolveRelative for a URL path: percent-decoded first (app:// protocol). */
export function resolveInside(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  return resolveRelative(root, decoded);
}

/** Project slug rule (design §3.6). */
export const SLUG_RE = /^[a-z0-9-]{1,40}$/;
export const isValidSlug = (s: unknown): s is string => typeof s === 'string' && SLUG_RE.test(s);

/** Only notifications may be granted to the renderer. */
export const isPermissionAllowed = (permission: string): boolean => permission === 'notifications';

/**
 * Chromium debugger switches. Fuses block Node's --inspect, but nothing blocks Chromium's remote
 * debugging, which gives full control of the renderer. Packaged builds refuse to start with them (P-04).
 */
export const DEBUGGER_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins'] as const;
export const hasDebuggerSwitch = (hasSwitch: (name: string) => boolean): boolean => DEBUGGER_SWITCHES.some((s) => hasSwitch(s));
