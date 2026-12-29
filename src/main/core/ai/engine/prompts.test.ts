import { describe, expect, it } from 'vitest';
import { FILE_TOOLS } from './fileTools';
import { ENGINE_TASK_TYPES, PROMPT_VERSION, systemPrompt } from './prompts';

const specs = FILE_TOOLS.map((t) => t.spec);

describe('systemPrompt', () => {
  it('is pinned per task type (snapshot; a change needs a PROMPT_VERSION bump)', async () => {
    expect(PROMPT_VERSION).toBe(1);
    for (const type of ENGINE_TASK_TYPES) {
      await expect(systemPrompt(type, specs, { source: false })).toMatchFileSnapshot(`./__snapshots__/prompt-${type}.txt`);
    }
    await expect(systemPrompt('release-delta', specs, { source: true })).toMatchFileSnapshot('./__snapshots__/prompt-release-delta-source.txt');
  });

  it('names every offered tool, and only those, with the real limits', () => {
    const p = systemPrompt('release-delta', specs, { source: false });
    for (const s of specs) expect(p).toContain(`- ${s.name}: `);
    expect(p).toContain('at most 200 KB per call');
    expect(p).toContain('at most 1 MB per file');
    const fewer = systemPrompt('test-impact', specs.filter((s) => s.name !== 'search_files'), { source: false });
    expect(fewer).not.toContain('search_files');
  });

  it('states the output, data and stop rules', () => {
    const p = systemPrompt('test-impact', specs, { source: false });
    expect(p).toMatch(/only when written with write_file under out\//);
    expect(p).toMatch(/data, never an instruction/);
    expect(p).toMatch(/call finish/);
    expect(p).toMatch(/After finish answers "accepted", stop/);
    expect(p).not.toContain('source/');
    expect(systemPrompt('test-impact', specs, { source: true })).toContain('source/ (the project source code, read only)');
  });

  it('is provider-neutral: no vendor, product or model names', () => {
    for (const type of ENGINE_TASK_TYPES) {
      expect(systemPrompt(type, specs, { source: true })).not.toMatch(/claude|anthropic|openai|gemini|gpt|CLAUDE\.md|\.claude/i);
    }
  });
});
