// MCP gate (F2-01c, design §3.1): sits between Claude Code and the Playwright MCP server on stdio and
// enforces, outside the agent's reach:
// - the tool allowlist: tools/list answers show only allowed tools, and a tools/call for any other tool is
//   answered with an error instead of reaching the server (Claude Code's --disallowedTools is the first
//   layer, this is the second);
// - the scheme block: browser_navigate only accepts absolute http: and https: URLs. Playwright MCP 0.0.87
//   itself blocks only file: (checkUrlAllowed), and its --blocked-origins is a request route that its own
//   help calls "not a security boundary". Pages cannot open chrome:, devtools:, view-source: or top-level
//   data: URLs themselves (the browser refuses), so the agent's navigate call is the path to close.
//
// Usage (argv, never a shell): node mcp-gate.cjs --allow <tool,tool,...> -- <server.js> [server args...]
// The server runs with this same Node, inherits the environment and stderr, and its exit code is ours.
// Transport: MCP stdio, one JSON-RPC message per line. Runs on the pinned runtime Node, no dependencies.
'use strict';

const { spawn } = require('node:child_process');

const NAVIGATE = 'browser_navigate';
const TOOL_NAME_RE = /^[a-z0-9_]{1,64}$/;
/** Longest line accepted from Claude Code (tool arguments are small). */
const MAX_CLIENT_LINE = 4 * 1024 * 1024;
/** Longest line accepted from the server (screenshots arrive inline as base64). */
const MAX_SERVER_LINE = 64 * 1024 * 1024;

function parseArgs(argv) {
  const sep = argv.indexOf('--');
  if (sep < 0 || argv[0] !== '--allow' || sep !== 2 || argv.length < 4) throw new Error('usage: mcp-gate.cjs --allow <tools> -- <server.js> [args...]');
  const allow = new Set(argv[1].split(',').filter(Boolean));
  if (allow.size === 0) throw new Error('mcp-gate: the allowlist is empty');
  for (const t of allow) if (!TOOL_NAME_RE.test(t)) throw new Error(`mcp-gate: not a tool name: ${t}`);
  return { allow, server: argv.slice(sep + 1) };
}

/** Why a navigate URL is refused, or null when it may pass. */
function navigateProblem(url) {
  if (typeof url !== 'string' || !URL.canParse(url)) return 'Use a full http:// or https:// URL.';
  const protocol = new URL(url).protocol;
  if (protocol !== 'http:' && protocol !== 'https:') return `The ${protocol} scheme is blocked; only http:// and https:// pages may be opened.`;
  return null;
}

function toolError(id, text) {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Blocked by QA Workbench: ${text}` }], isError: true } };
}

function idKey(id) {
  return JSON.stringify(id);
}

/**
 * The gate's decisions, without any I/O.
 * fromClient(line) -> { forward?: line, reply?: message }; fromServer(line) -> line to pass on.
 */
function createGate(allow) {
  const listIds = new Set();
  return {
    fromClient(line) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return {}; // not JSON-RPC: dropped
      }
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return {}; // batches are not part of MCP stdio since 2025-06-18
      const isRequest = typeof msg.method === 'string' && 'id' in msg;
      if (msg.method === 'tools/call' && !isRequest) return {}; // a call without an id is not MCP: dropped
      if (isRequest && msg.method === 'tools/list') listIds.add(idKey(msg.id));
      if (isRequest && msg.method === 'tools/call') {
        const name = msg.params && msg.params.name;
        if (typeof name !== 'string' || !allow.has(name)) return { reply: toolError(msg.id, `the tool ${typeof name === 'string' ? name : '(none)'} is not allowed in QA Workbench jobs.`) };
        if (name === NAVIGATE) {
          const problem = navigateProblem(msg.params.arguments && msg.params.arguments.url);
          if (problem) return { reply: toolError(msg.id, problem) };
        }
      }
      return { forward: JSON.stringify(msg) };
    },
    fromServer(line) {
      if (listIds.size === 0) return line;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return line;
      }
      if (msg === null || typeof msg !== 'object' || !('id' in msg) || 'method' in msg || !listIds.has(idKey(msg.id))) return line;
      listIds.delete(idKey(msg.id));
      if (msg.result && Array.isArray(msg.result.tools)) {
        msg.result.tools = msg.result.tools.filter((t) => t && allow.has(t.name));
      }
      return JSON.stringify(msg);
    },
  };
}

/** Splits a byte stream into lines; a line longer than max ends the stream with onTooLong. */
function lineReader(stream, max, onLine, onTooLong) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
    if (buf.length > max) {
      buf = '';
      onTooLong();
    }
  });
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
  const gate = createGate(opts.allow);
  const child = spawn(process.execPath, opts.server, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const stop = (why) => {
    if (why) process.stderr.write(`mcp-gate: ${why}\n`);
    child.stdin.end();
    setTimeout(() => child.kill(), 5000).unref();
  };
  child.on('error', (e) => {
    process.stderr.write(`mcp-gate: could not start the server: ${e.message}\n`);
    process.exit(1);
  });
  // 'close' fires after the server's stdout ended; the write callback waits until ours drained (pipes are
  // asynchronous on macOS), so the last message is never cut off.
  child.on('close', (code, signal) => process.stdout.write('', () => process.exit(code ?? (signal ? 1 : 0))));
  child.stdin.on('error', () => undefined);
  lineReader(
    process.stdin,
    MAX_CLIENT_LINE,
    (line) => {
      const out = gate.fromClient(line);
      if (out.reply) process.stdout.write(`${JSON.stringify(out.reply)}\n`);
      if (out.forward) child.stdin.write(`${out.forward}\n`);
    },
    () => stop('a message from the client was too long'),
  );
  lineReader(child.stdout, MAX_SERVER_LINE, (line) => process.stdout.write(`${gate.fromServer(line)}\n`), () => stop('a message from the server was too long'));
  process.stdin.on('end', () => stop());
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
}

if (require.main === module) main();

module.exports = { parseArgs, navigateProblem, createGate, NAVIGATE };
