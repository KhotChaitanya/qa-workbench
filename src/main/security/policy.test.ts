import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasDebuggerSwitch, isPermissionAllowed, isTrustedRendererUrl, isTrustedSender, isValidSlug, resolveInside, resolveRelative } from './policy';

describe('isTrustedRendererUrl', () => {
  it('accepts the app origin', () => {
    expect(isTrustedRendererUrl('app://qawb/index.html')).toBe(true);
    expect(isTrustedRendererUrl('app://qawb/')).toBe(true);
  });
  it('rejects other hosts, schemes and look-alikes', () => {
    for (const u of ['app://evil/index.html', 'app://qawb.evil/x', 'file:///index.html', 'https://qawb/', 'http://localhost:5173/', 'javascript:alert(1)', '', 'not a url']) {
      expect(isTrustedRendererUrl(u), u).toBe(false);
    }
    expect(isTrustedRendererUrl(undefined)).toBe(false);
    expect(isTrustedRendererUrl(null)).toBe(false);
  });
  it('accepts the dev origin only when given, and only exactly', () => {
    expect(isTrustedRendererUrl('http://localhost:5173/', 'http://localhost:5173')).toBe(true);
    expect(isTrustedRendererUrl('http://localhost:5174/', 'http://localhost:5173')).toBe(false);
    expect(isTrustedRendererUrl('http://localhost.evil.com:5173/', 'http://localhost:5173')).toBe(false);
  });
});

describe('isTrustedSender', () => {
  const top = (url: string) => ({ url, parent: null });
  it('accepts the app top-level frame', () => {
    expect(isTrustedSender(top('app://qawb/index.html'))).toBe(true);
  });
  it('refuses subframes, even on the app origin', () => {
    expect(isTrustedSender({ url: 'app://qawb/index.html', parent: top('app://qawb/index.html') })).toBe(false);
  });
  it('refuses other origins, destroyed frames and the dev origin unless given', () => {
    expect(isTrustedSender(top('https://staging.example.com/'))).toBe(false);
    expect(isTrustedSender(null)).toBe(false);
    expect(isTrustedSender(undefined)).toBe(false);
    expect(isTrustedSender(top('http://localhost:5173/'))).toBe(false);
    expect(isTrustedSender(top('http://localhost:5173/'), 'http://localhost:5173')).toBe(true);
  });
});

describe('resolveInside', () => {
  const root = path.resolve('/srv/renderer');
  it('resolves normal files', () => {
    expect(resolveInside(root, '/index.html')).toBe(path.join(root, 'index.html'));
    expect(resolveInside(root, '/assets/a%20b.js')).toBe(path.join(root, 'assets', 'a b.js'));
  });
  it('refuses traversal, encoded traversal, NUL and the root itself', () => {
    for (const p of ['/../secret', '/assets/../../secret', '/%2e%2e/secret', '/..%2fsecret', '/..\\secret', '/a%00b', '/', '', '/%E0%A4%A']) {
      expect(resolveInside(root, p), p).toBeNull();
    }
  });
});

describe('resolveRelative', () => {
  const root = path.resolve('/srv/data');
  it('does not decode percent escapes', () => {
    expect(resolveRelative(root, 'a%2e%2e/b')).toBe(path.join(root, 'a%2e%2e', 'b'));
    expect(resolveRelative(root, '100%.txt')).toBe(path.join(root, '100%.txt'));
  });
  it('refuses traversal and NUL', () => {
    for (const p of ['../x', 'a/../../x', 'a\u0000b', '', '/']) expect(resolveRelative(root, p), p).toBeNull();
  });
});

describe('slug and permissions', () => {
  it('validates slugs', () => {
    expect(isValidSlug('demo-app-1')).toBe(true);
    for (const s of ['', 'Demo', '../x', 'a b', 'a/b', 'x'.repeat(41), 42]) expect(isValidSlug(s), String(s)).toBe(false);
  });
  it('allows only notifications', () => {
    expect(isPermissionAllowed('notifications')).toBe(true);
    for (const p of ['media', 'geolocation', 'clipboard-read', 'openExternal']) expect(isPermissionAllowed(p)).toBe(false);
  });
});

describe('hasDebuggerSwitch', () => {
  it('detects Chromium remote-debugging switches only', () => {
    expect(hasDebuggerSwitch((n) => n === 'remote-debugging-port')).toBe(true);
    expect(hasDebuggerSwitch((n) => n === 'remote-debugging-pipe')).toBe(true);
    expect(hasDebuggerSwitch((n) => n === 'lang')).toBe(false);
    expect(hasDebuggerSwitch(() => false)).toBe(false);
  });
});
