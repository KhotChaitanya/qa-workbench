// Claude Code stream-json parser (F2-02a, design §3.1). One stdout line = one JSON event. Shapes are
// those S-01 recorded from Claude Code 2.1.348 (results/*/stream.jsonl): system/init, assistant
// (text, thinking, tool_use blocks), user (tool_result blocks), system/permission_denied,
// rate_limit_event, system/thinking_tokens, result. Anything else becomes `other` and is ignored here;
// the start gate (startGate.ts) decides whether init is acceptable.
//
// Logging: raw stream lines never go to the job log. summarize() gives one short line per event that
// matters: tool names, workspace-relative paths, the origin and path of a page (no query: it can carry
// tokens), limits and the result. Never the agent's text, its thinking, tool inputs or tool output.
import path from 'node:path';

export interface ResultEvent {
  kind: 'result';
  subtype: string;
  isError: boolean;
  numTurns: number | null;
  durationMs: number | null;
  costUsd: number | null;
  terminalReason: string | null;
  apiErrorStatus: number | null;
  /** Tool names the permission rules refused during the job. */
  deniedTools: string[];
  /** The final text (kept out of logs; F2-02b reads limit messages from it). */
  text: string;
}

export interface RateLimitEvent {
  kind: 'rate_limit';
  /** 'allowed' while under the limit; anything else means waiting or refused (F2-02b maps it). */
  status: string;
  rateLimitType: string | null;
  /** Epoch seconds, or null. */
  resetsAt: number | null;
}

export interface ApiRetryEvent {
  kind: 'api_retry';
  attempt: number | null;
  error: string | null;
}

export type StreamEvent =
  | { kind: 'init'; init: Record<string, unknown> }
  | { kind: 'tool_use'; id: string; name: string; input: unknown }
  | { kind: 'text'; chars: number }
  | { kind: 'thinking' }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean }
  | { kind: 'permission_denied'; tool: string }
  | RateLimitEvent
  | ApiRetryEvent
  | ResultEvent
  | { kind: 'other'; type: string }
  | { kind: 'invalid'; chars: number };

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** One stream line -> its events (an assistant or user message can carry several content blocks). */
export function parseStreamLine(line: string): StreamEvent[] {
  let m: Record<string, unknown> | null;
  try {
    m = obj(JSON.parse(line));
  } catch {
    m = null;
  }
  if (!m || typeof m.type !== 'string') return [{ kind: 'invalid', chars: line.length }];
  const type = m.type;
  const subtype = str(m.subtype);
  if (type === 'system' && subtype === 'init') return [{ kind: 'init', init: m }];
  if (type === 'system' && subtype === 'permission_denied') return [{ kind: 'permission_denied', tool: str(m.tool_name) ?? '(unknown)' }];
  if (type === 'system' && subtype === 'api_retry') return [{ kind: 'api_retry', attempt: num(m.attempt), error: str(m.error) ?? str(obj(m.error)?.type) }];
  if (type === 'rate_limit_event') {
    const info = obj(m.rate_limit_info) ?? {};
    return [{ kind: 'rate_limit', status: str(info.status) ?? 'unknown', rateLimitType: str(info.rateLimitType), resetsAt: num(info.resetsAt) }];
  }
  if (type === 'result') {
    const denials = Array.isArray(m.permission_denials) ? m.permission_denials.map((d) => str(obj(d)?.tool_name)).filter((t): t is string => t !== null) : [];
    return [
      {
        kind: 'result',
        subtype: subtype ?? 'unknown',
        isError: m.is_error !== false, // fail closed: a missing flag is an error
        numTurns: num(m.num_turns),
        durationMs: num(m.duration_ms),
        costUsd: num(m.total_cost_usd),
        terminalReason: str(m.terminal_reason),
        apiErrorStatus: num(m.api_error_status),
        deniedTools: denials,
        text: str(m.result) ?? '',
      },
    ];
  }
  if (type === 'assistant' || type === 'user') {
    const content = obj(m.message)?.content;
    if (!Array.isArray(content)) return [{ kind: 'other', type }];
    const out: StreamEvent[] = [];
    for (const c of content) {
      const b = obj(c);
      const bt = str(b?.type);
      if (!b || !bt) continue;
      if (type === 'assistant' && bt === 'tool_use') out.push({ kind: 'tool_use', id: str(b.id) ?? '', name: str(b.name) ?? '(unknown)', input: b.input });
      else if (type === 'assistant' && bt === 'text') out.push({ kind: 'text', chars: (str(b.text) ?? '').length });
      else if (type === 'assistant' && bt === 'thinking') out.push({ kind: 'thinking' });
      else if (type === 'user' && bt === 'tool_result') out.push({ kind: 'tool_result', toolUseId: str(b.tool_use_id) ?? '', isError: b.is_error === true });
    }
    return out;
  }
  return [{ kind: 'other', type: subtype ? `${type}/${subtype}` : type }];
}

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write']);

/** A path the agent named, shown relative to the workspace; anything outside it is not shown. */
function showPath(p: unknown, workspace: string, platform: NodeJS.Platform): string {
  if (typeof p !== 'string' || p === '') return '';
  const P = platform === 'win32' ? path.win32 : path.posix;
  const rel = P.relative(workspace, P.resolve(workspace, p));
  if (rel === '' || rel === '..' || rel.startsWith(`..${P.sep}`) || P.isAbsolute(rel)) return ' (outside the workspace)';
  return ` ${rel.split(P.sep).join('/')}`;
}

/** Origin and path only: a query or fragment can carry tokens. */
function showUrl(u: unknown): string {
  if (typeof u !== 'string' || !URL.canParse(u)) return '';
  const url = new URL(u);
  return url.protocol === 'http:' || url.protocol === 'https:' ? ` ${url.origin}${url.pathname}` : ` (${url.protocol} URL)`;
}

/** One job-log line for an event, or null for events that are not logged. */
export function summarize(e: StreamEvent, o: { workspace: string; platform: NodeJS.Platform }): string | null {
  switch (e.kind) {
    case 'init': {
      const version = str(e.init.claude_code_version) ?? '?';
      const tools = Array.isArray(e.init.tools) ? e.init.tools.length : 0;
      const servers = Array.isArray(e.init.mcp_servers) ? e.init.mcp_servers.map((s) => `${str(obj(s)?.name) ?? '?'} (${str(obj(s)?.status) ?? '?'})`) : [];
      return `[claude] started: Claude Code ${version}, ${tools} tools, MCP: ${servers.length ? servers.join(', ') : 'none'}`;
    }
    case 'tool_use': {
      const input = obj(e.input) ?? {};
      if (FILE_TOOLS.has(e.name)) return `[claude] ${e.name}${showPath(input.file_path, o.workspace, o.platform)}`;
      if (e.name === 'mcp__playwright__browser_navigate') return `[claude] browser: open${showUrl(input.url)}`;
      if (e.name.startsWith('mcp__playwright__browser_')) return `[claude] browser: ${e.name.slice('mcp__playwright__browser_'.length).replace(/_/g, ' ')}`;
      return `[claude] ${e.name}`;
    }
    case 'tool_result':
      return e.isError ? '[claude] a tool call failed' : null;
    case 'permission_denied':
      return `[claude] refused by the job's permissions: ${e.tool}`;
    case 'rate_limit':
      if (e.status === 'allowed') return null;
      return `[claude] rate limit: ${e.status}${e.rateLimitType ? ` (${e.rateLimitType})` : ''}${e.resetsAt !== null ? `, resets ${new Date(e.resetsAt * 1000).toISOString()}` : ''}`;
    case 'api_retry':
      return `[claude] API retry${e.attempt !== null ? ` ${e.attempt}` : ''}${e.error ? `: ${e.error}` : ''}`;
    case 'result':
      return `[claude] finished: ${e.subtype}${e.isError ? ' (error)' : ''}${e.numTurns !== null ? `, ${e.numTurns} turns` : ''}${e.durationMs !== null ? `, ${(e.durationMs / 1000).toFixed(1)} s` : ''}`;
    case 'invalid':
      return `[claude] unreadable stream line (${e.chars} characters)`;
    default:
      return null;
  }
}
