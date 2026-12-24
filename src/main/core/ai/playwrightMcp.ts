// Playwright MCP for browser AI jobs (F2-01c, design §3.1).
// - The server is the pinned @playwright/mcp in the runtime (runtime/pw/package.json), started by the
//   pinned Node through runtime/mcp-gate.cjs, which enforces the tool allowlist and the scheme block on
//   the stdio stream (see that file for why Playwright MCP's own origin options are not enough).
// - Tool lists: PLAYWRIGHT_MCP_TOOLS is what 0.0.87 exposes by default (read over stdio, tools/list,
//   2026-12-24). The allowlist is the design's; the denylist is every other exposed tool and goes to
//   --disallowedTools. A version bump must re-read the list (the test pins the version to this file).
// - Browser: headless, in-memory profile (--isolated), optional per-consumer storage state, every request
//   through the production guard (--proxy-server, loopback included via <-loopback>), no service workers,
//   no page-registered WebMCP tools (--no-webmcp: a page could otherwise add tools to the agent), file
//   output under <workspace>/mcp-artifacts. file: URLs and files outside the workspace are already
//   refused by Playwright MCP unless --allow-unrestricted-file-access, which is never passed.
import path from 'node:path';
import { InvocationError } from './claudeInvocation';

export const PLAYWRIGHT_MCP_VERSION = '0.0.87';
export const MCP_SERVER_NAME = 'playwright';

export const PLAYWRIGHT_MCP_TOOLS = [
  'browser_close',
  'browser_resize',
  'browser_console_messages',
  'browser_handle_dialog',
  'browser_emulate_media',
  'browser_evaluate',
  'browser_file_upload',
  'browser_drop',
  'browser_find',
  'browser_fill_form',
  'browser_press_key',
  'browser_type',
  'browser_navigate',
  'browser_navigate_back',
  'browser_network_requests',
  'browser_network_request',
  'browser_run_code_unsafe',
  'browser_take_screenshot',
  'browser_snapshot',
  'browser_click',
  'browser_drag',
  'browser_hover',
  'browser_select_option',
  'browser_tabs',
  'browser_wait_for',
] as const;

export type PlaywrightMcpTool = (typeof PLAYWRIGHT_MCP_TOOLS)[number];

/** Design §3.1: navigate, back, snapshot, click, type, fill form, select, press key, hover, wait, screenshot, close. */
export const BROWSER_TOOL_ALLOW: readonly PlaywrightMcpTool[] = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_hover',
  'browser_wait_for',
  'browser_take_screenshot',
  'browser_close',
];

export const BROWSER_TOOL_DENY: readonly PlaywrightMcpTool[] = PLAYWRIGHT_MCP_TOOLS.filter((t) => !BROWSER_TOOL_ALLOW.includes(t));

/** Claude Code's name for an MCP tool. */
export function claudeToolName(tool: string): string {
  return `mcp__${MCP_SERVER_NAME}__${tool}`;
}

export interface McpConfigInput {
  platform: NodeJS.Platform;
  /** The pinned runtime Node. */
  node: string;
  /** runtime/mcp-gate.cjs (resources/runtime in a packaged app). */
  gateScript: string;
  /** The installed runtime's pw folder (node_modules/@playwright/mcp inside). */
  pwDir: string;
  /** The job workspace; MCP output goes to <workspace>/mcp-artifacts. */
  workspace: string;
  /** The production guard's port on 127.0.0.1. */
  proxyPort: number;
  /** Per-consumer copy of the role's storage state, or null for a signed-out browser. */
  storageState?: string | null;
  /** runtimeEnv(): the allow-listed runtime environment (PATH, PLAYWRIGHT_BROWSERS_PATH, ...). */
  env: Record<string, string>;
}

export interface McpConfig {
  mcpServers: Record<string, { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }>;
}

export interface BrowserMcp {
  config: McpConfig;
  /** For the job settings (permissions.allow) and --disallowedTools. */
  allow: string[];
  deny: string[];
}

export function buildBrowserMcp(i: McpConfigInput): BrowserMcp {
  const p = i.platform === 'win32' ? path.win32 : path.posix;
  for (const [label, v] of [
    ['runtime Node', i.node],
    ['MCP gate', i.gateScript],
    ['runtime', i.pwDir],
    ['job workspace', i.workspace],
    ...(i.storageState ? [['storage state', i.storageState]] : []),
  ] as const) {
    // Windows: a drive-letter path (\x alone is relative to the current drive), as ruleAbs requires.
    const absolute = i.platform === 'win32' ? /^[A-Za-z]:\\/.test(v) : v.startsWith('/');
    if (!absolute) throw new InvocationError(`The ${label} path must be absolute.`);
  }
  if (!Number.isInteger(i.proxyPort) || i.proxyPort < 1 || i.proxyPort > 65535) throw new InvocationError('The guard port must be 1-65535.');
  const server = [
    p.join(i.pwDir, 'node_modules', '@playwright', 'mcp', 'cli.js'),
    '--headless',
    '--isolated',
    ...(i.storageState ? ['--storage-state', i.storageState] : []),
    '--proxy-server',
    `http://127.0.0.1:${i.proxyPort}`,
    '--proxy-bypass',
    '<-loopback>',
    '--block-service-workers',
    '--no-webmcp',
    '--output-dir',
    p.join(i.workspace, 'mcp-artifacts'),
  ];
  return {
    config: {
      mcpServers: {
        [MCP_SERVER_NAME]: { type: 'stdio', command: i.node, args: [i.gateScript, '--allow', BROWSER_TOOL_ALLOW.join(','), '--', ...server], env: { ...i.env } },
      },
    },
    allow: BROWSER_TOOL_ALLOW.map(claudeToolName),
    deny: BROWSER_TOOL_DENY.map(claudeToolName),
  };
}
