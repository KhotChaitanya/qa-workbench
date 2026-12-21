// Stray CLAUDE.md scan (design §3.1 "CLAUDE.md rule"): the job workspace and its ancestors must contain
// no CLAUDE.md files. Jobs live in <dataRoot>/.jobs/<id>/, so the folders checked are .jobs/, the data
// root and every ancestor of the data root. The user's personal ~/.claude/CLAUDE.md is not reported:
// S-01 showed restricted jobs do not load it, and Settings handles it (G-16, F1-06a).
import { ancestors, isUnder, pathFor, type PlatformEnv } from './syncedFolder';

export const CLAUDE_MD_NAMES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md'] as const;

export async function findStrayClaudeMd(dataRoot: string, e: PlatformEnv): Promise<string[]> {
  const p = pathFor(e.platform);
  const personal = p.join(e.home, '.claude', 'CLAUDE.md');
  const dirs = [p.join(dataRoot, '.jobs'), ...ancestors(dataRoot, e.platform)];
  const found: string[] = [];
  for (const dir of dirs) {
    for (const name of CLAUDE_MD_NAMES) {
      const file = p.join(dir, ...name.split('/'));
      if (isUnder(file, personal, e.platform)) continue;
      if (await e.exists(file)) found.push(file);
    }
  }
  return found;
}
