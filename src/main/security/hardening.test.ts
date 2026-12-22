import type { Session, WebContents } from 'electron';
import { describe, expect, it } from 'vitest';
import { hardenSession, hardenWebContents, type HardeningEvent } from './hardening';

type Listener = (...args: never[]) => unknown;

/** Records every handler and listener so a test can fire them. */
function fakeEmitter() {
  const listeners = new Map<string, Listener[]>();
  const handlers = new Map<string, Listener>();
  const obj = {
    on(event: string, l: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), l]);
      return obj;
    },
  } as Record<string, unknown>;
  const setter = (name: string) => (h: Listener) => handlers.set(name, h);
  for (const n of ['setWindowOpenHandler', 'setPermissionRequestHandler', 'setPermissionCheckHandler', 'setDevicePermissionHandler', 'setBluetoothPairingHandler', 'setDisplayMediaRequestHandler']) obj[n] = setter(n);
  const fire = (event: string, ...args: unknown[]) => {
    const ls = listeners.get(event);
    if (!ls?.length) throw new Error(`no listener for ${event}`);
    for (const l of ls) (l as (...a: unknown[]) => unknown)(...args);
  };
  const call = (name: string, ...args: unknown[]) => (handlers.get(name) as (...a: unknown[]) => unknown)(...args);
  return { obj, fire, call, listeners };
}

function navEvent(url: string) {
  return { url, prevented: false, preventDefault() {
    this.prevented = true;
  } };
}

describe('hardenWebContents', () => {
  function setup(devOrigin?: string) {
    const f = fakeEmitter();
    const events: HardeningEvent[] = [];
    hardenWebContents(f.obj as unknown as WebContents, { devOrigin, onBlocked: (e) => events.push(e) });
    return { ...f, events };
  }

  it('denies every new window and reports only the origin', () => {
    const { call, events } = setup();
    expect(call('setWindowOpenHandler', { url: 'https://evil.example/path?token=abc' })).toEqual({ action: 'deny' });
    expect(call('setWindowOpenHandler', { url: 'app://qawb/index.html' })).toEqual({ action: 'deny' });
    expect(events[0]).toEqual({ kind: 'window-open', detail: 'https://evil.example' });
    expect(JSON.stringify(events)).not.toContain('token');
  });

  for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    it(`${event}: blocks anything outside the app, allows the app`, () => {
      const { fire, events } = setup();
      for (const url of ['https://staging.example.com/', 'file:///etc/passwd', 'app://other/index.html', 'javascript:alert(1)', 'not a url']) {
        const e = navEvent(url);
        fire(event, e);
        expect(e.prevented, url).toBe(true);
      }
      const ok = navEvent('app://qawb/index.html#/runs');
      fire(event, ok);
      expect(ok.prevented).toBe(false);
      expect(events.every((x) => x.kind === 'navigation')).toBe(true);
    });
  }

  it('allows the dev server origin only when given', () => {
    const dev = setup('http://localhost:5173');
    const e1 = navEvent('http://localhost:5173/');
    dev.fire('will-navigate', e1);
    expect(e1.prevented).toBe(false);
    const prod = setup();
    const e2 = navEvent('http://localhost:5173/');
    prod.fire('will-navigate', e2);
    expect(e2.prevented).toBe(true);
  });

  it('refuses <webview> and the Bluetooth device picker', () => {
    const { fire } = setup();
    const w = navEvent('');
    fire('will-attach-webview', w);
    expect(w.prevented).toBe(true);
    const picked: string[] = [];
    const b = navEvent('');
    fire('select-bluetooth-device', b, [{ deviceId: 'd1' }], (id: string) => picked.push(id));
    expect(b.prevented).toBe(true);
    expect(picked).toEqual(['']);
  });
});

describe('hardenSession', () => {
  function setup(devOrigin?: string) {
    const f = fakeEmitter();
    const events: HardeningEvent[] = [];
    hardenSession(f.obj as unknown as Session, { devOrigin, onBlocked: (e) => events.push(e) });
    return { ...f, events };
  }

  it('permission requests: only notifications, only from the app', () => {
    const { call } = setup();
    const ask = (permission: string, requestingUrl: string) => {
      let granted: boolean | undefined;
      call('setPermissionRequestHandler', null, permission, (g: boolean) => (granted = g), { requestingUrl });
      return granted;
    };
    expect(ask('notifications', 'app://qawb/index.html')).toBe(true);
    expect(ask('notifications', 'https://staging.example.com/')).toBe(false);
    for (const p of ['media', 'geolocation', 'clipboard-read', 'openExternal', 'hid', 'serial', 'usb', 'fileSystem', 'display-capture', 'unknown']) expect(ask(p, 'app://qawb/index.html'), p).toBe(false);
  });

  it('permission checks follow the same rule', () => {
    const { call } = setup();
    expect(call('setPermissionCheckHandler', null, 'notifications', 'app://qawb')).toBe(true);
    expect(call('setPermissionCheckHandler', null, 'notifications', 'https://evil.example')).toBe(false);
    expect(call('setPermissionCheckHandler', null, 'clipboard-read', 'app://qawb')).toBe(false);
  });

  it('denies device access, pairing and screen capture', () => {
    const { call, fire } = setup();
    expect(call('setDevicePermissionHandler', { deviceType: 'usb', origin: 'app://qawb' })).toBe(false);
    let pairing: unknown;
    call('setBluetoothPairingHandler', {}, (r: unknown) => (pairing = r));
    expect(pairing).toEqual({ confirmed: false });
    let streams: unknown = 'unset';
    call('setDisplayMediaRequestHandler', {}, (s: unknown) => (streams = s));
    expect(streams).toBeNull();
    const answers: unknown[] = [];
    for (const [event, args] of [
      ['select-hid-device', [{}, (id?: string | null) => answers.push(id)]],
      ['select-serial-port', [[], null, (id: string) => answers.push(id)]],
      ['select-usb-device', [{}, (id?: string) => answers.push(id)]],
    ] as const) {
      const e = navEvent('');
      fire(event, e, ...args);
      expect(e.prevented, event).toBe(true);
    }
    expect(answers).toEqual([null, '', undefined]);
  });

  it('cancels downloads and reports only the origin', () => {
    const { fire, events } = setup();
    const e = navEvent('');
    fire('will-download', e, { getURL: () => 'https://cdn.example/file.zip?sig=secret' });
    expect(e.prevented).toBe(true);
    expect(events).toContainEqual({ kind: 'download', detail: 'https://cdn.example' });
  });

  it('hardens a session once (session-created and the default session may both arrive)', () => {
    const f = fakeEmitter();
    hardenSession(f.obj as unknown as Session);
    hardenSession(f.obj as unknown as Session);
    expect(f.listeners.get('will-download')).toHaveLength(1);
  });
});
