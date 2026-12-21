import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunSecrets } from './runSecrets';

let tmp: string;
let dir: string;
let rs: RunSecrets;
const posix = process.platform !== 'win32';
const creds = { accounts: { 'admin-01': { email: 'qa-demo-admin-01@mailinator.com', password: 'staging-only-1' } } };

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-rs-')));
  dir = path.join(tmp, 'userData', 'run-secrets');
  rs = new RunSecrets(dir);
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

describe('RunSecrets', () => {
  it.runIf(posix)('writes an owner-only file in an owner-only folder', async () => {
    const file = await rs.write('run-20261221-1', creds);
    expect(file).toBe(path.join(dir, 'run-20261221-1.json'));
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(creds);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
  });

  it('with(): the file exists only while the run does, also when the run fails', async () => {
    let seen = '';
    const out = await rs.with('run-1', creds, async (file) => {
      seen = file;
      await fs.access(file);
      return 'passed';
    });
    expect(out).toBe('passed');
    await expect(fs.access(seen)).rejects.toThrow();
    await expect(rs.with('run-2', creds, async () => { throw new Error('test process crashed'); })).rejects.toThrow(/crashed/);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('refuses run ids that could leave the folder', async () => {
    for (const bad of ['../x', 'a/b', '', '.hidden', 'x'.repeat(65)]) await expect(rs.write(bad, creds)).rejects.toThrow(/invalid run id/);
  });

  it('startup sweep deletes everything a crash left behind', async () => {
    await rs.write('run-a', creds);
    await rs.write('run-b', creds);
    await fs.writeFile(path.join(dir, 'run-c.json.1a2b.tmp'), 'half-written');
    await fs.mkdir(path.join(dir, 'odd'));
    expect(await new RunSecrets(dir).sweep()).toBe(4);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('sweep with no folder is a no-op', async () => {
    expect(await rs.sweep()).toBe(0);
  });

  it.runIf(posix)('never follows symlinks: neither a linked folder nor a linked entry loses its target', async () => {
    const outside = path.join(tmp, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'important');
    await fs.mkdir(dir, { recursive: true });
    await fs.symlink(path.join(outside, 'keep.txt'), path.join(dir, 'link.json'));
    await fs.symlink(outside, path.join(dir, 'linkdir'));
    expect(await rs.sweep()).toBe(2);
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('important');

    await fs.rm(dir, { recursive: true });
    await fs.symlink(outside, dir); // the folder itself is a link
    expect(await rs.sweep()).toBe(1);
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('important');
    await expect(fs.lstat(dir)).rejects.toThrow();
  });

  it.runIf(posix)('sweep repairs folder permissions', async () => {
    await fs.mkdir(dir, { recursive: true, mode: 0o755 });
    await fs.chmod(dir, 0o755);
    await rs.sweep();
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
  });
});
