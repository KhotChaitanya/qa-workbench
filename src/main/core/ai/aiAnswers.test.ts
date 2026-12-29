import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SchemaVersionGate } from '../schemaVersionGate';
import { AI_ANSWERS_MAX } from '../schemas/ai';
import { AI_ANSWERS_FILE, AiAnswers } from './aiAnswers';
import { SerialQueue } from './aiProfiles';

const entry = { profileId: 'p0000000c', model: 'claude-test', turns: 4, fallbackTurns: 1, answeredBy: { 'claude-other': 1 } };

let dir: string;
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-answers-')));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

function answers(warns: string[] = [], now: () => Date = () => new Date('2026-12-29T10:00:00Z'), gate = new SchemaVersionGate()) {
  return new AiAnswers(new FileStore(dir, { gate }), new SerialQueue(), { now, warn: (m) => warns.push(m) });
}

describe('AiAnswers (userData/ai-answers.json, design §3.4d, G3r M2)', () => {
  it('records a proposal\'s fallback answers and reads them back; unknown proposals give null', async () => {
    const a = answers();
    expect(await a.get('p-1')).toBeNull();
    await a.record('p-1', entry);
    expect(await a.get('p-1')).toEqual({ at: '2026-12-29T10:00:00.000Z', ...entry });
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, AI_ANSWERS_FILE), 'utf8')) as Record<string, unknown>;
    expect(onDisk).toEqual({ schemaVersion: 1, proposals: { 'p-1': { at: '2026-12-29T10:00:00.000Z', ...entry } } });
  });

  it(`keeps the newest ${AI_ANSWERS_MAX} proposals`, async () => {
    // A full file whose entries are not in time order on disk: p-0 is the oldest.
    const at = (i: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + i * 1000).toISOString();
    const full = Object.fromEntries([...Array(AI_ANSWERS_MAX).keys()].reverse().map((i) => [`p-${i}`, { at: at(i), ...entry }]));
    await fs.writeFile(path.join(dir, AI_ANSWERS_FILE), JSON.stringify({ schemaVersion: 1, proposals: full }));
    const a = answers();
    await a.record('p-new', entry);
    expect(await a.get('p-0')).toBeNull();
    expect(await a.get('p-1')).toEqual({ at: at(1), ...entry });
    expect(await a.get('p-new')).toEqual({ at: '2026-12-29T10:00:00.000Z', ...entry });
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, AI_ANSWERS_FILE), 'utf8')) as { proposals: Record<string, unknown> };
    expect(Object.keys(onDisk.proposals)).toHaveLength(AI_ANSWERS_MAX);
  });

  it('keeps a damaged file aside and starts a new one', async () => {
    await fs.writeFile(path.join(dir, AI_ANSWERS_FILE), '{"schemaVersion": 1, "proposals": [');
    const warns: string[] = [];
    const a = answers(warns);
    await a.record('p-1', entry);
    expect(await a.get('p-1')).toMatchObject(entry);
    const aside = (await fs.readdir(dir)).filter((n) => n.startsWith('ai-answers.damaged-'));
    expect(aside).toHaveLength(1);
    expect(await fs.readFile(path.join(dir, aside[0]!), 'utf8')).toBe('{"schemaVersion": 1, "proposals": [');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/^AI fallback answers file could not be read \(.+\); kept as ai-answers\.damaged-.+\.json, a new one starts\.$/);
  });

  it('never touches a file from a newer app (C-04); recording resolves and warns once', async () => {
    const newer = JSON.stringify({ schemaVersion: 7, proposals: {} });
    await fs.writeFile(path.join(dir, AI_ANSWERS_FILE), newer);
    const warns: string[] = [];
    const a = answers(warns);
    await a.record('p-1', entry);
    await a.record('p-2', entry);
    expect(await a.get('p-1')).toBeNull();
    expect(await fs.readFile(path.join(dir, AI_ANSWERS_FILE), 'utf8')).toBe(newer);
    expect(warns.map((w) => w.slice(0, 40))).toEqual([`${AI_ANSWERS_FILE} was saved by a newer QA Workbench`, 'AI fallback answers could not be recorded:'].map((w) => w.slice(0, 40)));
  });

  it('an entry the schema refuses is a warning, never an error for the job', async () => {
    const warns: string[] = [];
    const a = answers(warns);
    await expect(a.record('p-1', { ...entry, answeredBy: {} })).resolves.toBeUndefined();
    expect(await a.get('p-1')).toBeNull();
    expect(warns).toHaveLength(1);
  });
});
