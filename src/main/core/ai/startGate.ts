// Start gate (F2-02a, design §3.1): checks Claude Code's system/init event before the job may go on.
// Any problem stops the job ("Claude configuration drift"); a changed init shape is a problem too, so a
// Claude Code update that changes it fails closed (design §4 row 8).
//
// Rules (design §3.1 plus what S-01's 2.1.348 init shows):
// - tools: built-ins a subset of Read/Glob/Grep/Edit/Write; MCP tools a subset of the job's allowlist;
// - mcp_servers: exactly {playwright} (connected) for browser jobs, none otherwise;
// - plugins: only Claude Code's own (`source` ends in @builtin, S-01 finding 1);
// - permissionMode dontAsk; cwd = the workspace; additional_directories = the source folder or none;
// - skills and slash_commands empty (skills would add instructions; slash commands are disabled);
// - memory_paths empty: S-01's fallback run reported an auto-memory folder under ~/.claude/projects,
//   which jobEnv now disables; a run that still reports one is stopped;
// - claude_code_version at least CLAUDE_MIN.
// CLAUDE.md: init does not report loaded CLAUDE.md files (none of S-01's three runs has such a field),
// so the design's conditional rule cannot be checked here. The workspace and data folder checks
// (F2-01a) and CLAUDE_CODE_DISABLE_CLAUDE_MDS cover it instead.
import { ALLOWED_TOOLS } from './claudeInvocation';
import { CLAUDE_MIN, compareVersions, parseVersion } from './claudeStatus';

export interface GateExpectation {
  platform: NodeJS.Platform;
  /** Every spelling of the workspace the CLI may report (as given, and its real path). */
  workspace: string[];
  /** Knowledge jobs: the source folder (as given, and its real path); otherwise null. */
  sourceDir: string[] | null;
  /** Browser jobs: the MCP server name and its exact Claude tool names; otherwise null. */
  mcp: { server: string; allow: string[] } | null;
}

const BUILTIN: ReadonlySet<string> = new Set(ALLOWED_TOOLS);

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string) => {
    const s = p.replace(/[\\/]+$/, '');
    return platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const asObj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Problems with init, empty when the job may go on. */
export function checkInit(init: Record<string, unknown>, e: GateExpectation): string[] {
  const p: string[] = [];
  const changed = (field: string) => p.push(`init.${field} is missing or has an unknown shape`);

  if (init.type !== 'system' || init.subtype !== 'init') p.push('not a system/init event');

  // Tools
  if (!isStrArray(init.tools)) changed('tools');
  else {
    const mcpAllow = new Set(e.mcp?.allow ?? []);
    for (const t of init.tools) {
      if (t.startsWith('mcp__') ? !mcpAllow.has(t) : !BUILTIN.has(t)) p.push(`unexpected tool ${t}`);
    }
  }

  // MCP servers
  if (!Array.isArray(init.mcp_servers)) changed('mcp_servers');
  else {
    const servers = init.mcp_servers.map(asObj);
    if (servers.some((s) => !s || typeof s.name !== 'string')) changed('mcp_servers');
    else {
      const names = servers.map((s) => s!.name as string);
      const want = e.mcp ? [e.mcp.server] : [];
      if (names.length !== want.length || !want.every((w) => names.includes(w))) p.push(`MCP servers are [${names.join(', ')}], expected [${want.join(', ')}]`);
      for (const s of servers) {
        if (e.mcp && s!.name === e.mcp.server && s!.status !== 'connected') p.push(`MCP server ${e.mcp.server} is ${typeof s!.status === 'string' ? s!.status : 'not connected'}`);
      }
    }
  }

  // Plugins
  if (!Array.isArray(init.plugins)) changed('plugins');
  else {
    for (const pl of init.plugins) {
      const src = asObj(pl)?.source;
      if (typeof src !== 'string') changed('plugins');
      else if (!src.endsWith('@builtin')) p.push(`plugin ${src} is loaded`);
    }
  }

  if (init.permissionMode !== 'dontAsk') p.push(`permission mode is ${typeof init.permissionMode === 'string' ? init.permissionMode : 'unknown'}, expected dontAsk`);

  if (typeof init.cwd !== 'string') changed('cwd');
  else if (!e.workspace.some((w) => samePath(w, init.cwd as string, e.platform))) p.push('the working folder is not the job workspace');

  if (!isStrArray(init.additional_directories)) changed('additional_directories');
  else {
    const dirs = init.additional_directories;
    const ok = e.sourceDir ? dirs.length === 1 && e.sourceDir.some((s) => samePath(s, dirs[0]!, e.platform)) : dirs.length === 0;
    if (!ok) p.push(`extra folders are not as expected (${dirs.length} reported)`);
  }

  if (!isStrArray(init.skills)) changed('skills');
  else if (init.skills.length) p.push(`skills are loaded: ${init.skills.join(', ')}`);

  if (!isStrArray(init.slash_commands)) changed('slash_commands');
  else if (init.slash_commands.length) p.push(`slash commands are loaded: ${init.slash_commands.join(', ')}`);

  if (init.memory_paths !== undefined) {
    const mp = asObj(init.memory_paths);
    if (!mp) changed('memory_paths');
    else if (Object.values(mp).some((v) => v !== null && v !== '')) p.push(`memory folders are active (${Object.keys(mp).join(', ')})`);
  }

  const v = typeof init.claude_code_version === 'string' ? parseVersion(init.claude_code_version) : null;
  const min = parseVersion(CLAUDE_MIN);
  if (!v) changed('claude_code_version');
  else if (min && compareVersions(v, min) < 0) p.push(`Claude Code ${init.claude_code_version} is older than ${CLAUDE_MIN}`);

  return p;
}
