// AiStatus.check results for tests of AI jobs (UA-08a).
import type { ClaudeCodeProfile } from '../aiProfiles';
import type { AiCheck } from '../aiStatus';
import type { ClaudeStatusView } from '../claudeStatus';

export const CLAUDE_PROFILE: Readonly<ClaudeCodeProfile> = { id: 'p00000001', name: 'Claude Code', kind: 'claude-code', dataSharingAcceptedAt: '2026-12-24T08:00:00.000Z' };

/** What AiStatus.check returns for an active Claude Code profile with its data sharing accepted. */
export function claudeCheck(cs: ClaudeStatusView): AiCheck {
  return {
    status: {
      checkedAt: cs.checkedAt,
      ready: cs.blockers.length === 0,
      profile: { id: CLAUDE_PROFILE.id, name: CLAUDE_PROFILE.name, kind: 'claude-code', model: null, host: null },
      key: 'not-needed',
      blockers: [...cs.blockers],
      warnings: [...cs.warnings],
      lastQuota: null,
      capReached: false,
    },
    profile: { ...CLAUDE_PROFILE },
    claude: cs,
  };
}
