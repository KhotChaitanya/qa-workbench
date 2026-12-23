// Files kept out of a project's source/ checkout (F1-05b, FRS FR-04 AC3a, design §2 flow 9, failure mode 33).
// Shared by the main process (sparse checkout, change list, post-checkout check) and the Settings editor.
// No dependencies.
//
// Patterns use a small subset of gitignore syntax, the one git's non-cone sparse checkout reads:
// - a name pattern without "/" (".env*", "*.pem") matches at any depth;
// - a pattern with "/" ("config/prod.yml", "/top.txt") is relative to the repository root;
// - a trailing "/" (".claude/") matches folders only;
// - "*" matches any characters except "/", "?" one character except "/";
// - a matching folder excludes everything inside it.
// No "**", "[...]", "!", "#", "\" or spaces, so git and matchExcluded() below cannot disagree.

/** Agent configuration that must never reach AI jobs; always excluded, not editable. */
export const FIXED_EXCLUDES = ['.claude/', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json'] as const;

/** Secret files excluded unless the QA edits the list in Settings. */
export const DEFAULT_EXCLUDES = ['.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', '*.jks', 'id_rsa*', 'id_ed25519*', 'credentials*.json', 'secrets.*', '*.tfvars', '.npmrc'] as const;

export const MAX_EXCLUDES = 50;
export const MAX_EXCLUDE_LENGTH = 100;

const SEGMENT = '[A-Za-z0-9._@+~*?-]+';
/** Shape of one pattern (also used by the workbench.yaml schema). */
export const EXCLUDE_PATTERN_SOURCE = `^(?!.*\\*\\*)/?${SEGMENT}(/${SEGMENT})*/?$`;
const SHAPE = new RegExp(EXCLUDE_PATTERN_SOURCE);

/** Why a pattern cannot be used, or null when it can. */
export function excludePatternProblem(p: string): string | null {
  if (p.length === 0) return 'is empty';
  if (p.length > MAX_EXCLUDE_LENGTH) return `is longer than ${MAX_EXCLUDE_LENGTH} characters`;
  if (p.includes('**')) return 'uses "**", which is not supported; a name without "/" already matches in every folder';
  if (!SHAPE.test(p)) return 'may contain only letters, digits, . _ - @ + ~, the wildcards * and ?, and / between names (no spaces, no leading "!")';
  if (!/[^*?/]/.test(p)) return 'would exclude every file';
  return null;
}

/** Problems of a whole list, one message per bad entry ("line 3: …"). */
export function excludeListProblems(list: readonly string[]): string[] {
  const out: string[] = [];
  if (list.length > MAX_EXCLUDES) out.push(`at most ${MAX_EXCLUDES} patterns`);
  list.forEach((p, i) => {
    const why = excludePatternProblem(p);
    if (why) out.push(`line ${i + 1} "${p}" ${why}`);
  });
  return out;
}

/** The patterns in force: the fixed agent configuration first, then the editable list, without repeats. */
export function effectiveExcludes(editable: readonly string[]): string[] {
  return [...FIXED_EXCLUDES, ...editable].filter((p, i, a) => a.indexOf(p) === i);
}

/** Lines for `git sparse-checkout set --no-cone`: everything, then each exclusion. */
export function sparseLines(patterns: readonly string[]): string[] {
  return ['/*', ...patterns.map((p) => `!${p}`)];
}

interface Compiled {
  re: RegExp;
  dirOnly: boolean;
  anchored: boolean;
  pattern: string;
}

function compile(p: string, ignoreCase: boolean): Compiled {
  const dirOnly = p.endsWith('/');
  let body = dirOnly ? p.slice(0, -1) : p;
  const anchored = body.includes('/');
  if (body.startsWith('/')) body = body.slice(1);
  const src = body.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return { re: new RegExp(`^${src}$`, ignoreCase ? 'i' : ''), dirOnly, anchored, pattern: p };
}

/**
 * Returns a function telling which pattern excludes a repository path ("a/b/c.txt"), or null if none.
 * `ignoreCase` follows the checkout's core.ignorecase (true on macOS and Windows), as git does.
 */
export function excludeMatcher(patterns: readonly string[], ignoreCase: boolean): (relPath: string) => string | null {
  const compiled = patterns.map((p) => compile(p, ignoreCase));
  return (relPath) => {
    const parts = relPath.split('/').filter(Boolean);
    for (let k = 1; k <= parts.length; k++) {
      const isDir = k < parts.length;
      const prefix = parts.slice(0, k).join('/');
      const name = parts[k - 1] as string;
      for (const c of compiled) {
        if (c.dirOnly && !isDir) continue;
        if (c.re.test(c.anchored ? prefix : name)) return c.pattern;
      }
    }
    return null;
  };
}
