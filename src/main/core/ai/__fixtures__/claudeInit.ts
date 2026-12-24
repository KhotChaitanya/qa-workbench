// system/init as Claude Code 2.1.348 sent it in spike S-01 (restricted mode), with paths and ids
// replaced. Used by the start gate and adapter tests.
export const BUILTIN_PLUGINS = [
  'cc-plugin-sec-default',
  'cc-plugin-agents-md',
  'cc-plugin-telemetry',
  'cc-plugin-privacy',
  'cc-plugin-plugin-authoring',
  'cc-plugin-verbs',
  'cc-plugin-easel',
].map((name) => ({ name, path: 'builtin', source: `${name}@builtin` }));

export function initEvent(workspace: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'init',
    cwd: workspace,
    session_id: '00000000-0000-4000-8000-000000000001',
    tools: ['Edit', 'Glob', 'Grep', 'Read', 'Write'],
    mcp_servers: [],
    model: 'claude-opus-5-5',
    permissionMode: 'dontAsk',
    slash_commands: [],
    apiKeySource: 'none',
    claude_code_version: '2.1.348',
    output_style: 'default',
    agents: ['claude', 'Explore', 'general-purpose', 'Plan', 'statusline-setup', 'web-fetch'],
    skills: [],
    plugins: BUILTIN_PLUGINS,
    analytics_disabled: false,
    uuid: '00000000-0000-4000-8000-000000000002',
    sandbox_enabled: false,
    original_cwd: workspace,
    additional_directories: [],
    ...over,
  };
}

export function resultEvent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 5,
    duration_ms: 15807,
    total_cost_usd: 0.15,
    terminal_reason: 'completed',
    api_error_status: null,
    permission_denials: [],
    result: 'Done.',
    session_id: '00000000-0000-4000-8000-000000000001',
    ...over,
  };
}
