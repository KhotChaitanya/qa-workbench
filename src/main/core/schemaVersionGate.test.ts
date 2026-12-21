import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DataFileError, FileStore } from './fileStore';
import { NewerSchemaError, newerSchemaVersion, ReadOnlyError, SchemaVersionGate } from './schemaVersionGate';

describe('newerSchemaVersion', () => {
  it.each([
    [{ schemaVersion: 2 }, 2],
    [{ schemaVersion: 1 }, null],
    [{ schemaVersion: 0 }, null],
    [{ schemaVersion: '2' }, null],
    [{ schemaVersion: 1.5 }, null],
    [{}, null],
    [[{ schemaVersion: 2 }], null],
    [null, null],
    ['schemaVersion: 2', null],
  ])('%j -> %s', (data, expected) => expect(newerSchemaVersion(data)).toBe(expected));
});

describe('SchemaVersionGate', () => {
  it('turns read-only on the first newer file and keeps the first version seen per file', () => {
    const g = new SchemaVersionGate();
    expect(g.readOnly).toBe(false);
    expect(() => g.assertWritable('a.yaml')).not.toThrow();
    g.report('apps/x/app.yaml', 3);
    g.report('apps/x/app.yaml', 4);
    g.report('workbench.yaml', 2);
    expect(g.newerFiles).toEqual([{ relPath: 'apps/x/app.yaml', found: 3 }, { relPath: 'workbench.yaml', found: 2 }]);
    expect(() => g.assertWritable('a.yaml')).toThrow(ReadOnlyError);
    g.reset();
    expect(g.readOnly).toBe(false);
  });
});

describe('FileStore with a gate', () => {
  let root: string;
  let gate: SchemaVersionGate;
  let store: FileStore;
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-gate-fs-')));
    gate = new SchemaVersionGate();
    store = new FileStore(root, { gate });
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));
  const workbench = { schemaVersion: 1 as const, qaIdentity: { name: 'Asha', code: 'AS' } };

  it('a newer file is reported, not validated, and blocks every later write', async () => {
    await store.writeData('workbench', 'workbench.yaml', workbench);
    await fs.mkdir(path.join(root, 'apps', 'demo'), { recursive: true });
    // unknown fields from the newer format must not turn into a validation error
    await fs.writeFile(path.join(root, 'apps', 'demo', 'app.yaml'), 'schemaVersion: 2\nname: Demo\nnewField: {a: 1}\n');
    const err = await store.readData('app', 'apps/demo/app.yaml').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NewerSchemaError);
    expect(err).not.toBeInstanceOf(DataFileError);
    expect((err as Error).message).toMatch(/newer QA Workbench \(data format 2; this app supports 1\)/);
    expect(gate.newerFiles).toEqual([{ relPath: 'apps/demo/app.yaml', found: 2 }]);

    const before = await fs.readFile(path.join(root, 'workbench.yaml'), 'utf8');
    await expect(store.writeData('workbench', 'workbench.yaml', { ...workbench, qaIdentity: { name: 'B', code: 'BB' } })).rejects.toThrow(ReadOnlyError);
    await expect(store.writeAtomic('notes/new.txt', 'x')).rejects.toThrow(ReadOnlyError);
    expect(await fs.readFile(path.join(root, 'workbench.yaml'), 'utf8')).toBe(before);
    await expect(fs.access(path.join(root, 'notes'))).rejects.toThrow(); // not even the folder was made
    // reads of current-format files still work
    expect((await store.readData('workbench', 'workbench.yaml')).qaIdentity.code).toBe('AS');
  });

  it('works for JSON data files too', async () => {
    await fs.mkdir(path.join(root, 'runs', 'r1'), { recursive: true });
    await fs.writeFile(path.join(root, 'runs', 'r1', 'run.json'), JSON.stringify({ schemaVersion: 7 }));
    await expect(store.readData('run', 'runs/r1/run.json')).rejects.toThrow(NewerSchemaError);
    expect(gate.readOnly).toBe(true);
  });

  it('a store without a gate still refuses to read newer data but can write', async () => {
    const plain = new FileStore(root);
    await fs.writeFile(path.join(root, 'workbench.yaml'), 'schemaVersion: 2\n');
    await expect(plain.readData('workbench', 'workbench.yaml')).rejects.toThrow(NewerSchemaError);
    await expect(plain.writeAtomic('other.txt', 'x')).resolves.toBeUndefined();
  });
});
