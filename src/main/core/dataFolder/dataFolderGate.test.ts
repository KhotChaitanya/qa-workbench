import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DataFolderService } from './dataFolder';
import { DataFolderGate } from './dataFolderGate';

let tmp: string;
let svc: DataFolderService;
let picked: string | null;
let gate: DataFolderGate;
const identity = { name: 'Asha', code: 'AS' };

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-gate-')));
  const home = path.join(tmp, 'home');
  await fs.mkdir(path.join(home, 'userData'), { recursive: true });
  svc = new DataFolderService({ platform: process.platform, home, env: {}, userData: path.join(home, 'userData'), appDir: path.join(tmp, 'app') });
  picked = null;
  gate = new DataFolderGate(svc, async () => picked);
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

describe('DataFolderGate', () => {
  it('accepts the default folder', async () => {
    const r = await gate.initialize(svc.defaultDataRoot, identity);
    expect(r.ok && r.status.initialized).toBe(true);
  });
  it('refuses a path the user did not pick in the dialog', async () => {
    const r = await gate.initialize(path.join(tmp, 'elsewhere'), identity);
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/Choose/) });
    expect((await svc.status()).dataRoot).toBeNull();
  });
  it('accepts a picked folder and reports its check', async () => {
    picked = path.join(tmp, 'picked');
    expect(await gate.choose()).toEqual({ canceled: false, path: picked, check: { ok: true, state: 'missing' } });
    const r = await gate.initialize(picked, identity);
    expect(r.ok && r.status.dataRoot).toBe(picked);
  });
  it('reports a cancelled dialog and turns service errors into a reason', async () => {
    expect(await gate.choose()).toEqual({ canceled: true });
    const r = await gate.initialize(svc.defaultDataRoot);
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/name and short code/) });
  });
});
