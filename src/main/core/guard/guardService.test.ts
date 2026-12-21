import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GuardCore } from './guardCore';
import { handleGuardRequest, type GuardMessage, type GuardReply } from './protocol';
import { GuardService, type GuardWorkerPort } from './guardService';

const repo = path.resolve(__dirname, '../../../..');

/** A worker that runs in this process; `crash()` behaves like the process dying. */
function inProcessPort(opts: { hang?: boolean } = {}) {
  const core = new GuardCore({ resolve: async () => '127.0.0.1' });
  let onMsg: (r: GuardReply) => void = () => undefined;
  let onExit: (c: number) => void = () => undefined;
  let killed = false;
  const port: GuardWorkerPort & { crash(code: number): Promise<void>; killed: () => boolean } = {
    postMessage: (m: GuardMessage) => {
      if (opts.hang) return;
      void handleGuardRequest(core, m.req).then(
        (result) => onMsg({ id: m.id, ok: true, result }),
        (e: Error) => onMsg({ id: m.id, ok: false, error: e.message }),
      );
    },
    onMessage: (cb) => (onMsg = cb),
    onExit: (cb) => (onExit = cb),
    kill: () => {
      killed = true;
      for (const s of core.scopeNames()) void core.stop(s);
    },
    crash: async (code) => {
      for (const s of core.scopeNames()) await core.stop(s);
      onExit(code);
    },
    killed: () => killed,
  };
  return port;
}

function first<T>(a: T[]): T {
  if (a.length === 0) throw new Error('empty');
  return a[0] as T;
}

const tcpRefused = (port: number) =>
  new Promise<boolean>((res) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => (s.destroy(), res(false)));
    s.once('error', () => res(true));
  });

describe('GuardService', () => {
  it('starts and stops a scope through the worker', async () => {
    const svc = new GuardService(() => inProcessPort());
    const { ports } = await svc.start({ scope: 'run-1', allow: ['staging.qa.test'], deny: [], listeners: 2 });
    expect(ports).toHaveLength(2);
    expect(svc.isAvailable('run-1')).toBe(true);
    const summary = await svc.stop('run-1');
    expect(summary).toEqual({ hostsContacted: [], blocked: [] });
    expect(svc.isAvailable('run-1')).toBe(false);
    expect(await tcpRefused(first(ports))).toBe(true);
    svc.dispose();
  });

  it('refuses a second start of a running scope and passes worker errors through', async () => {
    const svc = new GuardService(() => inProcessPort());
    await svc.start({ scope: 'run-1', allow: [], deny: [], listeners: 1 });
    await expect(svc.start({ scope: 'run-1', allow: [], deny: [], listeners: 1 })).rejects.toThrow(/already running/);
    await expect(svc.start({ scope: 'bad scope!', allow: [], deny: [], listeners: 1 })).rejects.toThrow(/invalid scope/);
    expect(svc.runningScopes()).toEqual(['run-1']);
    svc.dispose();
  });

  it('when the worker dies every running scope is reported unavailable and not restarted', async () => {
    const ports: ReturnType<typeof inProcessPort>[] = [];
    const lost: string[] = [];
    const svc = new GuardService(
      () => {
        const p = inProcessPort();
        ports.push(p);
        return p;
      },
      { onUnavailable: (s) => lost.push(s) },
    );
    await svc.start({ scope: 'run-1', allow: [], deny: [], listeners: 1 });
    await svc.start({ scope: 'agent-2', allow: [], deny: [], listeners: 1 });
    await first(ports).crash(9);
    expect(lost.sort()).toEqual(['agent-2', 'run-1']);
    expect(svc.isAvailable('run-1')).toBe(false);
    expect(svc.runningScopes()).toEqual([]);
    expect((await svc.stop('run-1')).lost).toMatch(/exit code 9/);
    // A later start gets a fresh worker; the lost scopes stay stopped.
    await svc.start({ scope: 'run-3', allow: [], deny: [], listeners: 1 });
    expect(ports).toHaveLength(2);
    expect(svc.runningScopes()).toEqual(['run-3']);
    svc.dispose();
  });

  it('a stuck worker is killed after the timeout and its scopes are reported lost', async () => {
    const lost: string[] = [];
    const good = inProcessPort();
    const stuck = inProcessPort({ hang: true });
    let n = 0;
    const svc = new GuardService(() => (n++ === 0 ? good : stuck), { requestTimeoutMs: 100, onUnavailable: (s) => lost.push(s) });
    await svc.start({ scope: 'run-1', allow: [], deny: [], listeners: 1 });
    // Make the live worker hang from now on.
    (good as { postMessage: (m: GuardMessage) => void }).postMessage = () => undefined;
    await expect(svc.stop('run-1')).rejects.toThrow(/timed out/);
    expect(good.killed()).toBe(true);
    expect(lost).toEqual(['run-1']);
    svc.dispose();
  });
});

describe('guard worker process (fail closed)', () => {
  let child: ChildProcess;
  let target: http.Server;
  let targetPort = 0;

  beforeAll(async () => {
    target = http.createServer((_q, r) => r.end('ok'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', () => r()));
    targetPort = (target.address() as net.AddressInfo).port;
  });
  afterAll(async () => {
    child?.kill('SIGKILL');
    target.closeAllConnections();
    await new Promise((r) => target.close(r));
  });

  it('after kill -9 the proxy port refuses connections', async () => {
    // Same as a plain Node fork of the built worker: no parentPort, so it talks over process.send.
    child = spawn(process.execPath, ['-e', "require('jiti').createJiti(process.cwd() + '/').import(process.argv[1])", path.join(repo, 'src/main/guardWorker.ts')], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const port: GuardWorkerPort = {
      postMessage: (m) => child.send(m),
      onMessage: (cb) => child.on('message', (m) => cb(m as GuardReply)),
      onExit: (cb) => child.on('exit', (code, sig) => cb(code ?? (sig ? 137 : 0))),
      kill: () => void child.kill('SIGKILL'),
    };
    const lost: string[] = [];
    const svc = new GuardService(() => port, { onUnavailable: (s) => lost.push(s), requestTimeoutMs: 15_000 });
    const { ports } = await svc.start({ scope: 'run-1', allow: ['127.0.0.1'], deny: [], listeners: 1 });

    // Proxy works: absolute-form request through the listener.
    const body = await new Promise<string>((res, rej) => {
      const req = http.request({ host: '127.0.0.1', port: first(ports), path: `http://127.0.0.1:${targetPort}/`, agent: false }, (r) => {
        let b = '';
        r.on('data', (d) => (b += d));
        r.on('end', () => res(`${r.statusCode} ${b}`));
      });
      req.on('error', rej);
      req.end();
    });
    expect(body).toBe('200 ok');

    const exited = new Promise((r) => child.once('exit', r));
    process.kill(child.pid!, 'SIGKILL');
    await exited;
    expect(lost).toEqual(['run-1']);
    expect(await tcpRefused(first(ports))).toBe(true);
  }, 30_000);
});
