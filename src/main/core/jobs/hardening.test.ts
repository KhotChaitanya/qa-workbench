// C-06c: masking, job log files, timeouts, PID files and the orphan sweep.
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JobLogFiles } from './jobLogFile';
import { JobRunner, type JobInfo } from './jobRunner';
import { Masker } from './masker';
import { PidRegistry } from './pidRegistry';
import { processTable, spawnTree } from './processTree';
import { runProcess } from './runProcess';

let dir: string;
let script: string;
const posix = process.platform !== 'win32';
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitDead = async (pids: number[], ms = 3000) => {
  const until = Date.now() + ms;
  while (pids.some(alive) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  return pids.filter(alive);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// root -> child (same group) -> grandchild (detached: own group, like a Playwright browser).
// Prints {"pids":[...]} when all run. "leave": the root exits 500 ms later, leaving the others.
const TREE = `
const { spawn } = require('child_process');
const [role, mode] = [process.argv[2], process.argv[3]];
setInterval(() => {}, 1000);
if (role === 'grandchild') console.log('gc');
else if (role === 'child') {
  const g = spawn(process.execPath, [__filename, 'grandchild'], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  g.stdout.once('data', () => console.log('c ' + process.pid + ' ' + g.pid));
} else {
  const c = spawn(process.execPath, [__filename, 'child'], { stdio: ['ignore', 'pipe', 'inherit'] });
  c.stdout.once('data', (d) => {
    const [, cp, gp] = String(d).trim().split(' ');
    console.log(JSON.stringify({ pids: [process.pid, Number(cp), Number(gp)] }));
    if (mode === 'leave') setTimeout(() => process.exit(0), 500);
  });
}
`;
beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-c06c-')));
  script = path.join(dir, 'tree.js');
  await fs.writeFile(script, TREE);
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

describe('Masker', () => {
  it('masks plain, URL-encoded and JSON-escaped forms, longest value first', () => {
    const m = new Masker(['p@ss "word"/1', '482913']);
    m.add('482913-extra');
    expect(m.mask('pw=p@ss "word"/1 enc=' + encodeURIComponent('p@ss "word"/1') + ' json="p@ss \\"word\\"/1"')).toBe('pw=*** enc=*** json="***"');
    expect(m.mask('otp 482913-extra and 482913')).toBe('otp *** and ***');
  });
  it('ignores values too short to be secrets; masks Authorization and Bearer credentials by pattern', () => {
    const m = new Masker(['ab', '', 'x']);
    expect(m.mask('ab x')).toBe('ab x');
    expect(m.mask('Authorization: Basic dXNlcjpwYXNz')).toBe('Authorization: Basic ***');
    expect(m.mask('{"authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.x.y"}')).toBe('{"authorization": "Bearer ***"}');
    expect(m.mask('bearer abcdefghijk')).toBe('bearer ***');
  });
});

describe('JobRunner masking and log sink', () => {
  it('masks secret answers, ctx.mask values and global secrets in log, events, sink and error', async () => {
    const sink: string[] = [];
    const events: string[] = [];
    const r = new JobRunner({ secretValues: () => ['jira-token-123'], logSink: (_j: JobInfo, l) => sink.push(l) });
    r.onEvent((e) => e.kind === 'log' && events.push(e.line));
    r.register('otp', {
      writesData: false,
      locks: () => [],
      run: async (ctx) => {
        ctx.mask('staging-pass-1');
        const otp = await ctx.askUser('OTP?', { secret: true });
        ctx.log(`filled otp ${otp} with password staging-pass-1 and token jira-token-123`);
        throw new Error(`login failed for otp ${otp}`);
      },
    });
    const id = r.submit('otp', 'demo');
    await sleep(0);
    r.respond(id, r.get(id)!.prompt!.promptId, '772211');
    const info = await r.wait(id);
    expect(r.logOf(id)).toEqual(['filled otp *** with password *** and token ***']);
    expect(events).toEqual(r.logOf(id));
    expect(info.error).toBe('login failed for otp ***');
    expect(sink.join('\n')).not.toMatch(/772211|staging-pass-1|jira-token-123/);
    expect(sink).toContain('[status] failed: login failed for otp ***');
  });
  it('a throwing secret source or sink does not break the job', async () => {
    const r = new JobRunner({ secretValues: () => { throw new Error('keychain locked'); }, logSink: () => { throw new Error('disk full'); } });
    r.register('x', { writesData: false, locks: () => [], run: async (ctx) => { ctx.log('hi'); return 1; } });
    expect((await r.wait(r.submit('x', null))).status).toBe('succeeded');
  });
});

describe('JobLogFiles', () => {
  it('appends per job type and rotates at the size limit', async () => {
    const logs = new JobLogFiles(path.join(dir, 'logs'), 200);
    for (let i = 0; i < 6; i++) void logs.append('ai-test-design', 'abcdef12-3456', `line ${i} ${'x'.repeat(30)}`);
    void logs.append('../escape', 'id', 'refused');
    await logs.flush();
    const files = (await fs.readdir(path.join(dir, 'logs'))).sort();
    expect(files).toEqual(['ai-test-design.1.log', 'ai-test-design.log']);
    const current = await fs.readFile(path.join(dir, 'logs', 'ai-test-design.log'), 'utf8');
    expect(current.length).toBeLessThanOrEqual(200);
    expect(current).toMatch(/abcdef12 line 5/);
    expect((await fs.stat(path.join(dir, 'logs', 'ai-test-design.log'))).mode & 0o777).toBe(0o600);
  });
});

describe.runIf(posix)('timeouts', () => {
  it('spawnTree stops the tree when the time limit passes', async () => {
    let pids: number[] = [];
    const t = spawnTree(process.execPath, [script, 'root'], {
      cwd: dir, env: { PATH: process.env.PATH }, timeoutMs: 600, graceMs: 200,
      onStdout: (l) => l.startsWith('{') && (pids = (JSON.parse(l) as { pids: number[] }).pids),
    });
    expect(await t.exited).toMatchObject({ timedOut: true, stopped: true });
    expect(await waitDead(pids)).toEqual([]);
  });
  it('runProcess turns a timeout into a failed job', async () => {
    const r = new JobRunner();
    r.register('slow', { writesData: false, locks: () => [], run: (ctx) => runProcess(ctx, process.execPath, [script, 'root'], { cwd: dir, env: {}, timeoutMs: 500, graceMs: 200 }) });
    expect(await r.wait(r.submit('slow', null))).toMatchObject({ status: 'failed', error: 'timed out after 1 s' });
  });
});

describe.runIf(posix)('PID files and orphan sweep', () => {
  async function startTracked(registry: PidRegistry, mode = '') {
    let pids: number[] = [];
    const tree = spawnTree(process.execPath, [script, 'root', mode], {
      cwd: dir, env: { PATH: process.env.PATH }, graceMs: 200,
      onStdout: (l) => l.startsWith('{') && (pids = (JSON.parse(l) as { pids: number[] }).pids),
    });
    const untrack = await registry.track('job-1', tree.pid);
    while (pids.length === 0) await sleep(20);
    // wait until a snapshot has recorded the grandchild's own group (no fixed sleep: slow under load)
    const until = Date.now() + 5000;
    for (;;) {
      // Only finished files: an atomic write's .tmp file can be renamed away between readdir and readFile.
      const names = (await fs.readdir(registry.dir).catch(() => [] as string[])).filter((n) => n.endsWith('.json'));
      const text = names[0] ? await fs.readFile(path.join(registry.dir, names[0]), 'utf8').catch(() => null) : null;
      const f = text ? (JSON.parse(text) as { groups: { pgid: number }[] }) : null;
      if (f?.groups.some((g) => g.pgid === pids[2]) || Date.now() > until) break;
      await sleep(25);
    }
    return { tree, pids, untrack };
  }

  it('after a crash (tree never stopped), the next launch kills every recorded group', async () => {
    const pidDir = path.join(dir, 'pids-crash');
    // The old app "crashes": its tracker stops seeing anything (a dead app runs no timers).
    let crashed = false;
    const { pids } = await startTracked(new PidRegistry(pidDir, { snapshotMs: 50, table: async () => (crashed ? new Map() : processTable()) }));
    crashed = true;
    await sleep(150); // let any refresh already in flight finish
    const file = JSON.parse(await fs.readFile(path.join(pidDir, (await fs.readdir(pidDir))[0]!), 'utf8')) as { groups: { pgid: number }[] };
    expect(file.groups.map((g) => g.pgid).sort()).toEqual([pids[0], pids[2]].sort());
    // "next launch": a new registry on the same folder
    const res = await new PidRegistry(pidDir).sweep();
    expect(res).toMatchObject({ files: 1, skippedGroups: [] });
    expect(res.killedGroups.sort()).toEqual([pids[0], pids[2]].sort());
    expect(await waitDead(pids)).toEqual([]);
    expect(await fs.readdir(pidDir)).toEqual([]);
  });

  it('a root that exits on its own does not leave its detached grandchild running', async () => {
    const reg = new PidRegistry(path.join(dir, 'pids-leave'), { snapshotMs: 50 });
    const r = new JobRunner({ pids: reg });
    let pids: number[] = [];
    r.register('leave', {
      writesData: false, locks: () => [],
      run: (ctx) => runProcess(ctx, process.execPath, [script, 'root', 'leave'], {
        cwd: dir, env: { PATH: process.env.PATH },
        onStdout: (l) => l.startsWith('{') && (pids = (JSON.parse(l) as { pids: number[] }).pids),
      }),
    });
    expect((await r.wait(r.submit('leave', null))).status).toBe('succeeded');
    expect(await waitDead(pids)).toEqual([]);
    expect(await fs.readdir(reg.dir)).toEqual([]);
  });

  it('a normal stop removes the PID file', async () => {
    const reg = new PidRegistry(path.join(dir, 'pids-stop'), { snapshotMs: 50 });
    const { tree, pids, untrack } = await startTracked(reg);
    await tree.stop();
    await untrack();
    expect(await waitDead(pids)).toEqual([]);
    expect(await fs.readdir(reg.dir)).toEqual([]);
  });

  it('never kills a reused id: leader alive with another start time is skipped; empty groups are ignored', async () => {
    const pidDir = path.join(dir, 'pids-reuse');
    await fs.mkdir(pidDir);
    await fs.writeFile(path.join(pidDir, 'job-9-500.json'), JSON.stringify({ v: 1, jobId: 'job-9', platform: process.platform, root: { pid: 500, start: 'Mon Dec 21 09:00:00 2026' }, groups: [{ pgid: 500, start: 'Mon Dec 21 09:00:00 2026' }, { pgid: 600, start: 'Mon Dec 21 09:00:05 2026' }], updatedAt: '' }));
    await fs.writeFile(path.join(pidDir, 'broken.json'), '{not json');
    const fakeTable = async () => new Map([
      [500, { ppid: 1, pgid: 500, start: 'Mon Dec 21 11:11:11 2026' }], // pid 500 reused by another program
      [501, { ppid: 500, pgid: 500, start: 'Mon Dec 21 11:11:12 2026' }],
      // group 600 has no members any more
    ]);
    const res = await new PidRegistry(pidDir, { table: fakeTable }).sweep();
    expect(res).toEqual({ files: 2, killedGroups: [], skippedGroups: [500] });
    expect(await fs.readdir(pidDir)).toEqual([]);
  });

  it('refuses unsafe job ids', async () => {
    await expect(new PidRegistry(path.join(dir, 'p')).track('../x', 123)).rejects.toThrow(/invalid/);
  });
});
