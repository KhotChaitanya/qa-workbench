// About tab (AB-01): app.openLink through the real registerIpc and handle() (sender check, request schema).
// The screen names a key; the main process opens one fixed address. The expected addresses are written out
// here on purpose (not read from LINKS), so a changed address in links.ts fails this test.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
  opened: [] as string[],
  openExternal: null as null | ((url: string) => Promise<void>),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => {
      electron.handlers.set(channel, fn);
    },
  },
  app: { getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: {
    openExternal: (url: string) => {
      electron.opened.push(url);
      return electron.openExternal ? electron.openExternal(url) : Promise.resolve();
    },
  },
}));
// The native module is built for Electron; ipc.ts only uses it for app.info.
vi.mock('better-sqlite3', () => ({ default: class {} }));

import { CHANNELS } from '../shared/channels';
import { ipcSchemas } from '../shared/ipc';
import { LINK_TARGETS, LINKS, OPEN_FAILED_TEXT } from '../shared/links';
import { registerIpc, type Services } from './ipc';

const TRUSTED = { senderFrame: { url: 'app://qawb/index.html', parent: null } };

beforeEach(() => {
  electron.handlers.clear();
  electron.opened = [];
  electron.openExternal = null;
  // Only app.openLink is called here; no service is reached.
  registerIpc(undefined, {} as unknown as Services);
});

function handler(channel: string) {
  const fn = electron.handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn;
}

/** Calls app.openLink as Electron would and checks the answer against the response contract exactly. */
async function openLink(payload: unknown, event: unknown = TRUSTED): Promise<unknown> {
  const raw = await handler('app.openLink')(event, payload);
  expect(ipcSchemas['app.openLink'].response.parse(raw)).toStrictEqual(raw);
  return raw;
}

async function refused(payload: unknown, event: unknown = TRUSTED): Promise<string> {
  const e: unknown = await handler('app.openLink')(event, payload).then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, `${JSON.stringify(payload)} should be refused`).toBeInstanceOf(Error);
  return (e as Error).message;
}

describe('app.openLink (About tab)', () => {
  it('each target opens exactly its one fixed address', async () => {
    expect(await openLink({ target: 'author' })).toStrictEqual({ ok: true });
    expect(await openLink({ target: 'repository' })).toStrictEqual({ ok: true });
    expect(await openLink({ target: 'releases' })).toStrictEqual({ ok: true });
    expect(electron.opened).toStrictEqual([
      'https://github.com/KhotChaitanya',
      'https://github.com/KhotChaitanya/qa-workbench',
      'https://github.com/KhotChaitanya/qa-workbench/releases/latest',
    ]);
  });

  it('the list holds exactly these three targets, each an https address on github.com', () => {
    expect(LINK_TARGETS).toStrictEqual(['author', 'repository', 'releases']);
    for (const t of LINK_TARGETS) {
      const u = new URL(LINKS[t].url);
      expect([u.protocol, u.host, u.username, u.password, u.search, u.hash]).toStrictEqual(['https:', 'github.com', '', '', '', '']);
    }
  });

  it.each([
    ['inherited name __proto__', { target: '__proto__' }],
    ['inherited name constructor', { target: 'constructor' }],
    ['inherited name toString', { target: 'toString' }],
    ['inherited name hasOwnProperty', { target: 'hasOwnProperty' }],
    ['a label instead of a key', { target: 'Repository' }],
    ['a key in another case', { target: 'Author' }],
    ['a full address', { target: 'https://github.com/KhotChaitanya' }],
    ['another scheme', { target: 'file:///etc/passwd' }],
    ['an extra field next to a valid key', { target: 'author', url: 'https://example.test/' }],
    ['no target', {}],
    ['a number', { target: 1 }],
    ['null', { target: null }],
    ['an array', { target: ['author'] }],
    ['an object', { target: { toString: () => 'author' } }],
    ['a payload that is not an object', 'author'],
  ])('refuses %s without opening anything', async (_name, payload) => {
    await refused(payload);
    expect(electron.opened).toStrictEqual([]);
  });

  it('a null payload is read as {} and refused (no target)', async () => {
    await refused(null);
    expect(electron.opened).toStrictEqual([]);
  });

  it.each([
    ['another origin', { senderFrame: { url: 'https://example.test/', parent: null } }],
    ['a subframe on the app origin', { senderFrame: { url: 'app://qawb/index.html', parent: {} } }],
    ['a destroyed frame', { senderFrame: null }],
  ])('refuses an untrusted sender (%s) without opening anything', async (_name, event) => {
    expect(await refused({ target: 'author' }, event)).toBe('IPC app.openLink: untrusted sender');
    expect(electron.opened).toStrictEqual([]);
  });

  it('a browser that cannot be opened gives the plain text, without the system error', async () => {
    electron.openExternal = () => Promise.reject(new Error('spawn open ENOENT /Users/someone/secret-path'));
    const r = await openLink({ target: 'releases' });
    expect(r).toStrictEqual({ ok: false, error: 'Could not open your browser.' });
    expect(OPEN_FAILED_TEXT).toBe('Could not open your browser.');
    expect(JSON.stringify(r)).not.toMatch(/ENOENT|secret-path|spawn/);
    // The same for a synchronous throw.
    electron.openExternal = () => {
      throw new Error('boom');
    };
    expect(await openLink({ target: 'author' })).toStrictEqual({ ok: false, error: 'Could not open your browser.' });
    // A later success answers ok again; nothing is remembered between calls.
    electron.openExternal = null;
    expect(await openLink({ target: 'repository' })).toStrictEqual({ ok: true });
    expect(electron.opened).toStrictEqual([
      'https://github.com/KhotChaitanya/qa-workbench/releases/latest',
      'https://github.com/KhotChaitanya',
      'https://github.com/KhotChaitanya/qa-workbench',
    ]);
  });

  it('the old app.openReleases channel is gone: not allow-listed, no schema, no handler', () => {
    expect((CHANNELS as readonly string[]).includes('app.openReleases')).toBe(false);
    expect(Object.hasOwn(ipcSchemas, 'app.openReleases')).toBe(false);
    expect(electron.handlers.has('app.openReleases')).toBe(false);
    expect(electron.handlers.has('app.openLink')).toBe(true);
  });
});
