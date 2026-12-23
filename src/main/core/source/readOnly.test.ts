import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree, setTreeReadOnly, writableFiles } from './readOnly';

let dir: string;
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-ro-')));
});
afterEach(async () => {
  await removeTree(dir);
});

describe('read-only helpers (F1-05c)', () => {
  it('any write bit counts as writable (owner, group or others)', async () => {
    // chmod after writing: the mode given to writeFile is reduced by the umask.
    for (const [n, m] of [['owner', 0o644], ['group', 0o464], ['others', 0o446], ['none', 0o444]] as const) {
      await fs.writeFile(path.join(dir, n), n);
      await fs.chmod(path.join(dir, n), m);
    }
    expect(await writableFiles(dir)).toEqual(['group', 'others', 'owner']);
    expect(await setTreeReadOnly(dir, true)).toBe(3);
    expect(await writableFiles(dir)).toEqual([]);
    expect(await setTreeReadOnly(dir, true)).toBe(0); // nothing left to change
  });

  it('restoring gives the owner write permission only; removeTree deletes read-only trees', async () => {
    await fs.mkdir(path.join(dir, 'a/b'), { recursive: true });
    await fs.writeFile(path.join(dir, 'a/b/f.txt'), 'x', { mode: 0o444 });
    await setTreeReadOnly(dir, false);
    expect((await fs.stat(path.join(dir, 'a/b/f.txt'))).mode & 0o777).toBe(0o644);
    await setTreeReadOnly(dir, true);
    await removeTree(path.join(dir, 'a'));
    await expect(fs.access(path.join(dir, 'a'))).rejects.toThrow();
  });
});
