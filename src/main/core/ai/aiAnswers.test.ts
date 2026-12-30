import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SchemaVersionGate } from '../schemaVersionGate';
import { AI_ANSWERS_MAX } from '../schemas/ai';
import { AI_ANSWERS_FILE, AiAnswers, fallbackWarning, storedModelNames, UNNAMED_MODEL } from './aiAnswers';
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

describe('fallback names and warning (UA-12)', () => {
  it('stores only model ids: other names become unnamed-model, counts merged, object property names count from 0', () => {
    expect(storedModelNames({ 'claude-x': 2, 'claude-***': 1, 'a b': 1 })).toEqual({ 'claude-x': 2, [UNNAMED_MODEL]: 2 });
    expect(storedModelNames(JSON.parse('{"constructor": 1, "__proto__": 2}') as Record<string, number>)).toEqual({ constructor: 1, [UNNAMED_MODEL]: 2 });
    expect(storedModelNames({})).toEqual({});
  });

  it('says how many turns came from which model, in plain words', () => {
    const base = { model: 'claude-sonnet-5-6', turns: 5 };
    expect(fallbackWarning({ ...base, fallbackTurns: 1, answeredBy: { 'claude-fb': 1 } })).toBe(
      "1 of 5 AI turns was answered by claude-fb after claude-sonnet-5-6 declined it (Anthropic's refusal fallback). Check this proposal with extra care.",
    );
    expect(fallbackWarning({ ...base, fallbackTurns: 4, answeredBy: { 'b-model': 1, 'a-model': 2, [UNNAMED_MODEL]: 1 } })).toBe(
      "4 of 5 AI turns were answered by a-model (2), b-model (1) and an unnamed model (1) after claude-sonnet-5-6 declined them (Anthropic's refusal fallback). Check this proposal with extra care.",
    );
    // Most turns first, then by name: z-model answered more turns, so it comes before a-model.
    expect(fallbackWarning({ ...base, fallbackTurns: 4, answeredBy: { 'a-model': 1, 'z-model': 3 } })).toContain('answered by z-model (3) and a-model (1) after');
    expect(fallbackWarning({ model: 'm', turns: 1, fallbackTurns: 1, answeredBy: { [UNNAMED_MODEL]: 1 } })).toBe(
      "1 of 1 AI turn was answered by an unnamed model after m declined it (Anthropic's refusal fallback). Check this proposal with extra care.",
    );
  });
});
