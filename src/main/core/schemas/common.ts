// Shared JSON Schema fragments (FRS §22). Plain `as const` objects, inlined (no $ref) so json-schema-to-ts
// can derive TypeScript types from the same source that ajv validates.

/** Current schemaVersion of every data file. SchemaVersionGate (C-04) handles newer versions. */
export const SCHEMA_VERSION = 1 as const;
export const schemaVersion = { type: 'integer', const: SCHEMA_VERSION } as const;

export const isoDateTime = { type: 'string', format: 'date-time' } as const;
export const isoDate = { type: 'string', format: 'date' } as const;

export const shortText = { type: 'string', minLength: 1, maxLength: 200 } as const;
export const longText = { type: 'string', maxLength: 20000 } as const;

/** Project slug (design §3.6). */
export const slug = { type: 'string', pattern: '^[a-z0-9-]{1,40}$' } as const;

/** Ids used as file or folder names: approvals, proposals, jobs, runs, releases, doc entries, local bugs. */
export const safeId = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' } as const;

/** Test case id: TC-<APP>-<MODULE>-<NNN> (FR-06 AC2). */
export const testCaseId = { type: 'string', pattern: '^TC-[A-Z0-9]+-[A-Z0-9]+-[0-9]{3,}$' } as const;

/** Role name used in accounts, sessions and test cases. */
export const role = { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' } as const;

/**
 * Host name, lower case, already IDNA-normalised by the app; optional leading "*." for suffix rules
 * (design §3.3). IPv4 literals also match (they are denied unless listed).
 */
export const host = {
  type: 'string',
  maxLength: 253,
  pattern: '^(\\*\\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$',
} as const;

/**
 * A host as the guard recorded it (run records): canonical DNS name, IPv4 or IPv6 literal, or the
 * guard's printable stand-in for an invalid host. Display data only; never used as a rule.
 */
export const recordedHost = { type: 'string', minLength: 1, maxLength: 253, pattern: '^[\\x21-\\x7e]+$' } as const;

export const httpUrl = { type: 'string', format: 'uri', pattern: '^https?://' } as const;

/** Lower-case hex SHA-256. */
export const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' } as const;

/**
 * Relative path inside a project or run folder: no leading slash or backslash, no drive letter,
 * no ".." segment, no NUL. FileStore (C-02) still runs its own containment check.
 */
export const relPath = {
  type: 'string',
  minLength: 1,
  maxLength: 400,
  pattern: '^(?![\\\\/])(?![A-Za-z]:)(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$))[^\\u0000]+$',
} as const;

export const androidPackage = { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$' } as const;

/** AI proposal types (FRS §3.4; one per AI task family). [inferred from FR-03/05/06/07/10/12/13] */
export const PROPOSAL_TYPES = ['test-cases', 'script', 'script-heal', 'knowledge', 'release-delta', 'test-impact', 'accounts', 'bug-draft', 'explore-draft'] as const;

/** Items that go through the approval journal: every proposal type plus direct test-case edits. */
export const ITEM_TYPES = ['test-case', ...PROPOSAL_TYPES] as const;
