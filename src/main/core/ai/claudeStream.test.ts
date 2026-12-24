import { describe, expect, it } from 'vitest';
import { initEvent, resultEvent } from './__fixtures__/claudeInit';
import { parseStreamLine, summarize, type StreamEvent } from './claudeStream';

const WS = '/Users/qa/QA-Workbench/.jobs/job1';
const o = { workspace: WS, platform: 'darwin' as const };
const line = (m: object) => JSON.stringify(m);
const assistant = (content: unknown[]) => line({ type: 'assistant', message: { content }, session_id: 's' });

describe('parseStreamLine (S-01 shapes)', () => {
  it('init keeps the whole event for the gate', () => {
    const init = initEvent(WS);
    expect(parseStreamLine(line(init))).toEqual([{ kind: 'init', init }]);
  });

  it('assistant blocks: tool_use, text, thinking; several per message', () => {
    const ev = parseStreamLine(
      assistant([
        { type: 'thinking', thinking: '', signature: 'x' },
        { type: 'text', text: 'secret-ish words' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: `${WS}/TASK.md` }, caller: { type: 'direct' } },
        { type: 'unknown_block' },
        null,
      ]),
    );
    expect(ev).toEqual([{ kind: 'thinking' }, { kind: 'text', chars: 16 }, { kind: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: `${WS}/TASK.md` } }]);
  });

  it('user tool_result blocks with the error flag', () => {
    const ev = parseStreamLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }, { type: 'tool_result', tool_use_id: 't2', is_error: true }] } }));
    expect(ev).toEqual([
      { kind: 'tool_result', toolUseId: 't1', isError: false },
      { kind: 'tool_result', toolUseId: 't2', isError: true },
    ]);
  });

  it('blocks are read only from their own side', () => {
    expect(parseStreamLine(line({ type: 'user', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }))).toEqual([]);
    expect(parseStreamLine(line({ type: 'assistant', message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } }))).toEqual([]);
    expect(parseStreamLine(line({ type: 'assistant', message: {} }))).toEqual([{ kind: 'other', type: 'assistant' }]);
  });

  it('permission_denied, rate_limit_event, api_retry', () => {
    expect(parseStreamLine(line({ type: 'system', subtype: 'permission_denied', tool_name: 'Read', message: 'x' }))).toEqual([{ kind: 'permission_denied', tool: 'Read' }]);
    expect(parseStreamLine(line({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1797846000, rateLimitType: 'five_hour' } }))).toEqual([
      { kind: 'rate_limit', status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1797846000 },
    ]);
    expect(parseStreamLine(line({ type: 'rate_limit_event' }))).toEqual([{ kind: 'rate_limit', status: 'unknown', rateLimitType: null, resetsAt: null }]);
    expect(parseStreamLine(line({ type: 'system', subtype: 'api_retry', attempt: 2, error: 'rate_limit' }))).toEqual([{ kind: 'api_retry', attempt: 2, error: 'rate_limit' }]);
    expect(parseStreamLine(line({ type: 'system', subtype: 'api_retry', error: { type: 'overloaded_error' } }))).toEqual([{ kind: 'api_retry', attempt: null, error: 'overloaded_error' }]);
  });

  it('result, with denials from permission_denials', () => {
    expect(parseStreamLine(line(resultEvent({ permission_denials: [{ tool_name: 'Read', tool_use_id: 'x', tool_input: {} }, { tool_name: 7 }] })))).toEqual([
      { kind: 'result', subtype: 'success', isError: false, numTurns: 5, durationMs: 15807, costUsd: 0.15, terminalReason: 'completed', apiErrorStatus: null, deniedTools: ['Read'], text: 'Done.' },
    ]);
  });

  it('a result without is_error counts as an error (fail closed)', () => {
    const [r] = parseStreamLine(line({ type: 'result', subtype: 'success' }));
    expect(r).toMatchObject({ kind: 'result', isError: true, numTurns: null, text: '' });
    const [r2] = parseStreamLine(line(resultEvent({ is_error: 'false' })));
    expect(r2).toMatchObject({ isError: true });
  });

  it('other events and broken lines', () => {
    expect(parseStreamLine(line({ type: 'system', subtype: 'thinking_tokens' }))).toEqual([{ kind: 'other', type: 'system/thinking_tokens' }]);
    expect(parseStreamLine(line({ type: 'stream_event' }))).toEqual([{ kind: 'other', type: 'stream_event' }]);
    expect(parseStreamLine('{oops')).toEqual([{ kind: 'invalid', chars: 5 }]);
    expect(parseStreamLine('[1]')).toEqual([{ kind: 'invalid', chars: 3 }]);
    expect(parseStreamLine('{"type":3}')).toEqual([{ kind: 'invalid', chars: 10 }]);
  });
});

describe('summarize (job log)', () => {
  const s = (e: StreamEvent) => summarize(e, o);
  const tool = (name: string, input: unknown): StreamEvent => ({ kind: 'tool_use', id: 't', name, input });

  it('init: version, tool count, MCP servers', () => {
    expect(s({ kind: 'init', init: initEvent(WS) })).toBe('[claude] started: Claude Code 2.1.348, 5 tools, MCP: none');
    expect(s({ kind: 'init', init: initEvent(WS, { mcp_servers: [{ name: 'playwright', status: 'connected' }] }) })).toBe('[claude] started: Claude Code 2.1.348, 5 tools, MCP: playwright (connected)');
  });

  it('file tools: workspace-relative path; outside the workspace not shown', () => {
    expect(s(tool('Read', { file_path: `${WS}/inputs/brd.md` }))).toBe('[claude] Read inputs/brd.md');
    expect(s(tool('Write', { file_path: 'out/cases.json' }))).toBe('[claude] Write out/cases.json');
    expect(s(tool('Read', { file_path: '/Users/qa/.ssh/id_rsa' }))).toBe('[claude] Read (outside the workspace)');
    expect(s(tool('Read', { file_path: '../job10/TASK.md' }))).toBe('[claude] Read (outside the workspace)');
    expect(s(tool('Read', { file_path: WS }))).toBe('[claude] Read (outside the workspace)');
    expect(s(tool('Edit', {}))).toBe('[claude] Edit');
  });

  it('Windows paths', () => {
    const w = { workspace: 'D:\\QA\\.jobs\\job1', platform: 'win32' as const };
    expect(summarize(tool('Read', { file_path: 'D:\\QA\\.jobs\\job1\\inputs\\a.md' }), w)).toBe('[claude] Read inputs/a.md');
    expect(summarize(tool('Read', { file_path: 'C:\\Users\\qa\\x' }), w)).toBe('[claude] Read (outside the workspace)');
  });

  it('other tools by name only (no patterns, no inputs)', () => {
    expect(s(tool('Grep', { pattern: 'password' }))).toBe('[claude] Grep');
    expect(s(tool('Glob', { pattern: '**/*' }))).toBe('[claude] Glob');
  });

  it('browser: page origin and path only, no query or fragment', () => {
    expect(s(tool('mcp__playwright__browser_navigate', { url: 'https://staging.example.com/reset?token=abc#x' }))).toBe('[claude] browser: open https://staging.example.com/reset');
    expect(s(tool('mcp__playwright__browser_navigate', { url: 'chrome://settings' }))).toBe('[claude] browser: open (chrome: URL)');
    expect(s(tool('mcp__playwright__browser_navigate', { url: 'nope' }))).toBe('[claude] browser: open');
    expect(s(tool('mcp__playwright__browser_type', { text: 'Secret#1' }))).toBe('[claude] browser: type');
    expect(s(tool('mcp__playwright__browser_take_screenshot', {}))).toBe('[claude] browser: take screenshot');
  });

  it('the agent text and thinking are never logged', () => {
    expect(s({ kind: 'text', chars: 10 })).toBeNull();
    expect(s({ kind: 'thinking' })).toBeNull();
    expect(s({ kind: 'tool_result', toolUseId: 't', isError: false })).toBeNull();
    expect(s({ kind: 'tool_result', toolUseId: 't', isError: true })).toBe('[claude] a tool call failed');
    expect(s({ kind: 'other', type: 'x' })).toBeNull();
  });

  it('limits, denials, retries, result, broken lines', () => {
    expect(s({ kind: 'rate_limit', status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1 })).toBeNull();
    expect(s({ kind: 'rate_limit', status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1797846000 })).toBe('[claude] rate limit: rejected (five_hour), resets 2026-12-21T09:40:00.000Z');
    expect(s({ kind: 'rate_limit', status: 'allowed_warning', rateLimitType: null, resetsAt: null })).toBe('[claude] rate limit: allowed_warning');
    expect(s({ kind: 'permission_denied', tool: 'Read' })).toBe("[claude] refused by the job's permissions: Read");
    expect(s({ kind: 'api_retry', attempt: 2, error: 'rate_limit' })).toBe('[claude] API retry 2: rate_limit');
    expect(s({ kind: 'api_retry', attempt: null, error: null })).toBe('[claude] API retry');
    const [r] = parseStreamLine(line(resultEvent({ result: 'The password is Secret#1' })));
    expect(s(r!)).toBe('[claude] finished: success, 5 turns, 15.8 s');
    const [r2] = parseStreamLine(line({ type: 'result', subtype: 'error_max_turns', is_error: true }));
    expect(s(r2!)).toBe('[claude] finished: error_max_turns (error)');
    expect(s({ kind: 'invalid', chars: 5 })).toBe('[claude] unreadable stream line (5 characters)');
  });
});
