import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { descendants, spawnTree, type ProcessTree } from './processTree';

describe('descendants (pure)', () => {
  it('follows parent links and pulls in detached groups led by descendants', () => {
    const t = new Map([
      [100, { ppid: 1, pgid: 100 }], // job root, own group
      [101, { ppid: 100, pgid: 100 }], // child, same group
      [102, { ppid: 101, pgid: 102 }], // browser: detached, leads its own group
      [103, { ppid: 102, pgid: 102 }], // browser renderer
      [104, { ppid: 1, pgid: 102 }], // browser helper already re-parented to launchd
      [200, { ppid: 1, pgid: 200 }], // unrelated
      [201, { ppid: 200, pgid: 200 }],
    ]);
    const { pids, groups } = descendants(t, 100);
    expect([...pids].sort()).toEqual([100, 101, 102, 103, 104]);
    expect([...groups].sort()).toEqual([100, 102]);
  });
});

// Real processes (macOS/Linux). The Windows path (taskkill /T /F) is checked in the Windows run.
const posix = process.platform !== 'win32';
let dir: string;
let script: string;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// node tree.js <mode>: root -> child (same group) -> grandchild (detached: own group, like a browser).
// Prints {"pids":[root, child, grandchild]} once all three run. Modes:
//   default: default signal handling; graceful: root prints "graceful" and exits on SIGINT;
//   stubborn: every process ignores SIGINT and SIGTERM; leave: root exits after start, child stays.
const TREE = `
const { spawn } = require('child_process');
const [role, mode] = [process.argv[2], process.argv[3]];
if (mode === 'stubborn') { process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}); }
setInterval(() => {}, 1000);
if (role === 'grandchild') { process.send ? 0 : 0; console.log('gc ' + process.pid); }
else if (role === 'child') {
  const g = spawn(process.execPath, [__filename, 'grandchild', mode], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  g.stdout.once('data', () => console.log('c ' + process.pid + ' ' + g.pid));
} else {
  if (mode === 'graceful') process.on('SIGINT', () => { console.log('graceful'); process.exit(0); });
  const c = spawn(process.execPath, [__filename, 'child', mode], { stdio: ['ignore', 'pipe', 'inherit'] });
  c.stdout.once('data', (d) => {
    const [, cp, gp] = String(d).trim().split(' ');
    console.log(JSON.stringify({ pids: [process.pid, Number(cp), Number(gp)] }));
    if (mode === 'leave') setTimeout(() => process.exit(0), 100);
  });
  process.stdin.on('data', (d) => console.log('echo ' + String(d).trim()));
  console.log('env FOO=' + process.env.FOO + ' HOME=' + (process.env.HOME ?? 'unset'));
}
`;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-tree-'));
  script = path.join(dir, 'tree.js');
  await fs.writeFile(script, TREE);
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function start(mode: string, opts: Partial<Parameters<typeof spawnTree>[2]> = {}) {
  const out: string[] = [];
  let pids: number[] = [];
  let ready!: () => void;
  const started = new Promise<void>((r) => (ready = r));
  const tree: ProcessTree = spawnTree(process.execPath, [script, 'root', mode], {
    cwd: dir,
    env: { FOO: 'bar', PATH: process.env.PATH },
    graceMs: 300,
    onStdout: (l) => {
      out.push(l);
      if (l.startsWith('{"pids"')) {
        pids = (JSON.parse(l) as { pids: number[] }).pids;
        ready();
      }
    },
    ...opts,
  });
  await started;
  return { tree, out, pids };
}
const waitDead = async (pids: number[], ms = 3000) => {
  const until = Date.now() + ms;
  while (pids.some(alive) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  return pids.filter(alive);
};

describe.runIf(posix)('spawnTree on a real process tree', () => {
  it('stop() ends the root, its child and a detached grandchild (own process group)', async () => {
    const { tree, pids } = await start('default');
    expect(pids.every(alive)).toBe(true);
    await tree.stop();
    expect(await waitDead(pids)).toEqual([]);
    expect(await tree.exited).toMatchObject({ stopped: true });
  });

  it('SIGINT first: a process that handles it exits without escalation', async () => {
    const { tree, out, pids } = await start('graceful', { stopSignals: ['SIGINT', 'SIGTERM'], graceMs: 5000 });
    const t0 = Date.now();
    await tree.stop();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await waitDead(pids)).toEqual([]);
    expect(out).toContain('graceful');
  });

  it('escalates to SIGKILL when SIGINT and SIGTERM are ignored', async () => {
    const { tree, pids } = await start('stubborn', { stopSignals: ['SIGINT', 'SIGTERM'], graceMs: 300 });
    const t0 = Date.now();
    await tree.stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
    expect(await waitDead(pids)).toEqual([]);
    expect((await tree.exited).signal).toBe('SIGKILL');
  });

  it('an aborted job signal stops the tree', async () => {
    const ac = new AbortController();
    const { tree, pids } = await start('default', { signal: ac.signal });
    ac.abort();
    expect(await tree.exited).toMatchObject({ stopped: true });
    expect(await waitDead(pids)).toEqual([]);
  });

  it('a root that exits on its own does not leave its child running', async () => {
    const { tree, pids } = await start('leave');
    expect(await tree.exited).toMatchObject({ code: 0, stopped: false });
    expect(await waitDead(pids.slice(0, 2))).toEqual([]);
    // The detached grandchild's group was left by its re-parented leader: known limitation, swept by C-06c.
    process.kill(pids[2]!, 'SIGKILL');
  });

  it('interrupt() sends one signal without escalating', async () => {
    const { tree, out, pids } = await start('graceful');
    await tree.interrupt('SIGINT');
    await tree.exited;
    expect(out).toContain('graceful');
    await tree.stop(); // cleans up the rest
    expect(await waitDead(pids)).toEqual([]);
  });

  it('passes exactly the given environment and lets the job write to stdin', async () => {
    const { tree, out } = await start('default', { stdin: true });
    expect(out).toContain('env FOO=bar HOME=unset');
    tree.write('123456\n');
    const until = Date.now() + 2000;
    while (!out.includes('echo 123456') && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    expect(out).toContain('echo 123456');
    await tree.stop();
  });

  it('a missing program ends with an exit and no throw', async () => {
    const t = spawnTree(path.join(dir, 'no-such-program'), [], { cwd: dir, env: {} });
    expect(await t.exited).toMatchObject({ code: null, stopped: false });
  });
});

describe.runIf(posix)('killAllTrees (app quit)', () => {
  it('kills every live tree at once, even while a graceful stop is still waiting', async () => {
    const { killAllTrees } = await import('./processTree');
    const a = await start('stubborn', { stopSignals: ['SIGINT', 'SIGTERM'], graceMs: 60_000 });
    const b = await start('default');
    void a.tree.stop(); // would take 2 minutes
    const t0 = Date.now();
    await killAllTrees();
    expect(await waitDead([...a.pids, ...b.pids])).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe.runIf(posix)('runProcess inside a JobRunner job', () => {
  it('logs output and cancelling the job stops the whole tree', async () => {
    const { JobRunner, projectLock } = await import('./jobRunner');
    const { runProcess } = await import('./runProcess');
    const r = new JobRunner();
    let pids: number[] = [];
    r.register('proc', {
      writesData: false,
      locks: (p) => [projectLock(p!)],
      run: (ctx) =>
        runProcess(ctx, process.execPath, [script, 'root', 'default'], {
          cwd: dir,
          env: { PATH: process.env.PATH },
          graceMs: 300,
          onStdout: (l) => {
            if (l.startsWith('{"pids"')) pids = (JSON.parse(l) as { pids: number[] }).pids;
          },
        }),
    });
    const id = r.submit('proc', 'demo');
    const until = Date.now() + 5000;
    while (pids.length === 0 && Date.now() < until) await new Promise((res) => setTimeout(res, 25));
    expect(pids.every(alive)).toBe(true);
    r.cancel(id);
    expect((await r.wait(id)).status).toBe('cancelled');
    expect(await waitDead(pids)).toEqual([]);
    expect(r.logOf(id).some((l) => l.startsWith('{"pids"'))).toBe(true);
  });
});
