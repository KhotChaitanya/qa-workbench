import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStore } from '../fileStore';
import { SchemaVersionGate } from '../schemaVersionGate';
import { SerialQueue } from './aiProfiles';
import { AI_USAGE_FILE, AiUsageLedger, capTokens, localDay, nextLocalMidnight } from './aiUsage';

let dir: string;
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qawb-aiu-')));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

// Local times: the ledger counts per local calendar day of this machine.
let now = new Date(2026, 11, 29, 23, 30);
function ledger(warns: string[] = []) {
  const store = new FileStore(dir, { gate: new SchemaVersionGate() });
  return new AiUsageLedger(store, new SerialQueue(), { now: () => now, warn: (m) => warns.push(m) });
}
const u = (input: number, cachedInput = 0, cacheWrite = 0, output = 0) => ({ input, cachedInput, cacheWrite, output });

describe('AiUsageLedger (§3.10)', () => {
  beforeEach(() => {
    now = new Date(2026, 11, 29, 23, 30);
  });

  it('adds every response to the local day of the profile, apart per profile', async () => {
    const l = ledger();
    await l.record('p00000001', u(100, 50, 10, 20));
    await l.record('p00000001', u(1, 2, 3, 4));
    await l.record('p00000002', u(7));
    expect(await l.today('p00000001')).toEqual({ inputTokens: 101, cachedInputTokens: 52, cacheWriteTokens: 13, outputTokens: 24, requests: 2 });
    expect((await l.today('p00000002')).inputTokens).toBe(7);
    now = new Date(2026, 11, 30, 0, 10); // past local midnight: a new day
    expect((await l.today('p00000001')).requests).toBe(0);
    const f = JSON.parse(await fs.readFile(path.join(dir, AI_USAGE_FILE), 'utf8')) as { profiles: Record<string, { days: Record<string, unknown> }> };
    expect(Object.keys(f.profiles.p00000001!.days)).toEqual(['2026-12-29']);
  });

  it('keeps the last 31 days only', async () => {
    const l = ledger();
    now = new Date(2026, 10, 28, 12); // 31 days before 29 Dec: dropped
    await l.record('p00000001', u(1));
    now = new Date(2026, 10, 29, 12); // 30 days before: kept
    await l.record('p00000001', u(1));
    now = new Date(2026, 11, 29, 12);
    await l.record('p00000001', u(1));
    const f = JSON.parse(await fs.readFile(path.join(dir, AI_USAGE_FILE), 'utf8')) as { profiles: Record<string, { days: Record<string, unknown> }> };
    expect(Object.keys(f.profiles.p00000001!.days).sort()).toEqual(['2026-11-29', '2026-12-29']);
  });

  it('counts the full prompt and the output against the cap; off without a cap; resets at the next local midnight', async () => {
    const l = ledger();
    expect(await l.capCheck('p00000001', 1000)).toEqual({ reached: false, used: 0 });
    await l.record('p00000001', u(100, 600, 200, 99)); // 999
    expect(await l.capCheck('p00000001', 1000)).toEqual({ reached: false, used: 999 });
    await l.record('p00000001', u(0, 0, 0, 1)); // 1000
    expect(await l.capCheck('p00000001', 1000)).toEqual({ reached: true, used: 1000, resetsAt: new Date(2026, 11, 30).toISOString() });
    expect(await l.capCheck('p00000001', undefined)).toEqual({ reached: false, used: 1000 });
    now = new Date(2026, 11, 30, 0, 0, 1);
    expect((await l.capCheck('p00000001', 1000)).reached).toBe(false);
  });

  it('records the last quota event per profile', async () => {
    const l = ledger();
    expect(await l.lastQuota('p00000001')).toBeNull();
    await l.recordQuota('p00000001', null);
    expect(await l.lastQuota('p00000001')).toEqual({ at: now.toISOString(), resetsAt: null });
    await l.recordQuota('p00000001', Date.UTC(2026, 11, 30, 8));
    expect(await l.lastQuota('p00000001')).toEqual({ at: now.toISOString(), resetsAt: '2026-12-30T08:00:00.000Z' });
  });

  it('keeps a damaged ledger aside and starts a new one', async () => {
    await fs.writeFile(path.join(dir, AI_USAGE_FILE), '{nope');
    const warns: string[] = [];
    const l = ledger(warns);
    await l.record('p00000001', u(5));
    expect((await l.today('p00000001')).inputTokens).toBe(5);
    const aside = (await fs.readdir(dir)).filter((n) => n.startsWith('ai-usage.damaged-'));
    expect(aside).toHaveLength(1);
    expect(await fs.readFile(path.join(dir, aside[0]!), 'utf8')).toBe('{nope');
    expect(warns).toHaveLength(1);
  });

  it('never touches a ledger from a newer app (C-04); recording resolves and warns once', async () => {
    const newer = JSON.stringify({ schemaVersion: 9, profiles: {} });
    await fs.writeFile(path.join(dir, AI_USAGE_FILE), newer);
    const warns: string[] = [];
    const l = ledger(warns);
    await l.record('p00000001', u(5));
    await l.recordQuota('p00000001', null);
    expect(await l.today('p00000001')).toEqual({ inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, requests: 0 });
    expect(await l.capCheck('p00000001', 10_000)).toEqual({ reached: false, used: 0 });
    expect(await fs.readFile(path.join(dir, AI_USAGE_FILE), 'utf8')).toBe(newer);
    expect(await fs.readdir(dir)).toEqual([AI_USAGE_FILE]);
    expect(warns.map((w) => w.slice(0, 30))).toEqual([`${AI_USAGE_FILE} was saved by a newer`.slice(0, 30), 'AI usage could not be recorded']);
  });

  it('a damaged ledger in a read-only folder blocks nothing: reads give zero, writes resolve', async () => {
    await fs.writeFile(path.join(dir, AI_USAGE_FILE), '{nope');
    const gate = new SchemaVersionGate();
    gate.report('other.json', 2); // some other file came from a newer app
    const warns: string[] = [];
    const l = new AiUsageLedger(new FileStore(dir, { gate }), new SerialQueue(), { now: () => now, warn: (m) => warns.push(m) });
    await l.record('p00000001', u(5));
    expect((await l.capCheck('p00000001', 10_000)).used).toBe(0);
    expect(await fs.readFile(path.join(dir, AI_USAGE_FILE), 'utf8')).toBe('{nope');
    expect(warns.length).toBeGreaterThan(0);
  });

  it('helpers: local day, next local midnight, cap tokens', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
    expect(nextLocalMidnight(new Date(2026, 11, 31, 10))).toEqual(new Date(2027, 0, 1));
    expect(capTokens({ inputTokens: 1, cachedInputTokens: 2, cacheWriteTokens: 3, outputTokens: 4, requests: 9 })).toBe(10);
  });
});
