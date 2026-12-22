// Canonical sheet fields (FRS FR-02 US-DI-02 AC1). Shared by the main process and the renderer; no
// dependencies. "required" fields must be mapped before a sheet can be imported (AC3). The required
// sets are [inferred]: a test case needs what it says and checks; a bug needs what identifies it and
// whether it is still open.

export type SheetKind = 'test-cases' | 'bugs';

export interface SheetField {
  name: string;
  label: string;
  required: boolean;
  /** Lower-case header texts that suggest this field (exact match after normalising). */
  aliases: string[];
}

export const SHEET_FIELDS: Record<SheetKind, SheetField[]> = {
  'test-cases': [
    { name: 'id', label: 'Test case ID', required: false, aliases: ['id', 'test case id', 'tc id', 'tcid', 'case id', 'test id', 'test case no', 'tc no', 'sr no', 's no'] },
    { name: 'title', label: 'Title', required: true, aliases: ['title', 'test case', 'test case title', 'test case name', 'name', 'summary', 'scenario', 'test scenario', 'description', 'test case description'] },
    { name: 'module', label: 'Module', required: false, aliases: ['module', 'feature', 'component', 'area', 'functional area', 'screen'] },
    { name: 'role', label: 'Role', required: false, aliases: ['role', 'user role', 'user', 'persona', 'user type'] },
    { name: 'preconditions', label: 'Preconditions', required: false, aliases: ['preconditions', 'pre conditions', 'pre-conditions', 'precondition', 'pre-requisites', 'prerequisites', 'pre requisite'] },
    { name: 'steps', label: 'Steps', required: true, aliases: ['steps', 'test steps', 'step', 'steps to execute', 'procedure', 'actions', 'test procedure'] },
    { name: 'expected', label: 'Expected result', required: true, aliases: ['expected', 'expected result', 'expected results', 'expected outcome', 'expected behaviour', 'expected behavior'] },
    { name: 'priority', label: 'Priority', required: false, aliases: ['priority', 'prio', 'importance'] },
    { name: 'requirementRefs', label: 'Requirement refs', required: false, aliases: ['requirement', 'requirements', 'requirement id', 'req id', 'req', 'requirement refs', 'user story', 'story', 'frs ref'] },
  ],
  bugs: [
    { name: 'id', label: 'Bug ID', required: true, aliases: ['id', 'bug id', 'defect id', 'issue id', 'key', 'issue key', 'bug no', 'defect no'] },
    { name: 'title', label: 'Title', required: true, aliases: ['title', 'summary', 'bug title', 'defect title', 'description', 'bug summary', 'issue'] },
    { name: 'module', label: 'Module', required: false, aliases: ['module', 'feature', 'component', 'components', 'area', 'screen'] },
    { name: 'severity', label: 'Severity', required: false, aliases: ['severity', 'sev', 'priority', 'impact'] },
    { name: 'status', label: 'Status', required: true, aliases: ['status', 'state', 'bug status', 'defect status'] },
    { name: 'steps', label: 'Steps', required: false, aliases: ['steps', 'steps to reproduce', 'repro steps', 'str', 'reproduction steps'] },
    { name: 'expected', label: 'Expected result', required: false, aliases: ['expected', 'expected result', 'expected behaviour', 'expected behavior'] },
    { name: 'actual', label: 'Actual result', required: false, aliases: ['actual', 'actual result', 'actual behaviour', 'actual behavior', 'observed'] },
    { name: 'foundOn', label: 'Found on', required: false, aliases: ['found on', 'found in', 'environment', 'env', 'build', 'found date', 'reported on', 'created'] },
    { name: 'releaseRef', label: 'Release', required: false, aliases: ['release', 'fix version', 'fix versions', 'version', 'sprint', 'release ref', 'target release'] },
  ],
};

/** Header text as compared: trimmed, inner whitespace collapsed, lower case. */
export const normalizeHeader = (h: string): string => h.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Header cells as shown and as saved: inner whitespace collapsed, trimmed, trailing empty cells dropped. */
export function headerCells(row: readonly string[]): string[] {
  const out = row.map((c) => c.replace(/\s+/g, ' ').trim());
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

/** Suggested mapping field -> header for a header row. Each header is used once; for each field the
 *  earliest alias that matches wins (so "Severity" beats "Priority" for a bug's severity). */
export function suggestMapping(kind: SheetKind, headers: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const used = new Set<string>();
  const key = (h: string) => normalizeHeader(h).replace(/[.:#*]+$/, '').trim();
  for (const f of SHEET_FIELDS[kind]) {
    for (const alias of f.aliases) {
      const hit = headers.find((h) => h.trim() !== '' && !used.has(h) && key(h) === alias);
      if (hit !== undefined) {
        out[f.name] = hit;
        used.add(hit);
        break;
      }
    }
  }
  return out;
}

/** Required fields not mapped to a header that exists in the row. */
export function missingRequired(kind: SheetKind, columns: Record<string, string>, headers: readonly string[]): string[] {
  return SHEET_FIELDS[kind].filter((f) => f.required && !(columns[f.name] !== undefined && headers.includes(columns[f.name] ?? ''))).map((f) => f.name);
}
