// Document manifests, release notes, sheet mappings, test cases, accounts, local bugs (FRS §22, FR-02/03/06/10/13).
import { isoDate, isoDateTime, longText, relPath, role, safeId, schemaVersion, sha256, shortText, testCaseId } from './common';

const strings = { type: 'array', items: shortText, default: [] } as const;

export const docManifestSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'docType', 'entries'],
  properties: {
    schemaVersion,
    docType: { enum: ['prd', 'frs', 'test-case-sheet', 'bug-sheet'] },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'date', 'status', 'files', 'hash', 'uploadedBy', 'uploadedAt'],
        properties: {
          id: safeId,
          title: shortText,
          module: shortText,
          version: shortText,
          date: isoDate,
          status: { enum: ['current', 'superseded'] },
          supersedes: safeId,
          files: { type: 'array', minItems: 1, items: relPath },
          hash: sha256,
          uploadedBy: shortText,
          uploadedAt: isoDateTime,
        },
      },
    },
  },
} as const;

export const releaseManifestSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'releases'],
  properties: {
    schemaVersion,
    releases: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'folder', 'label', 'stagingDeployedOn', 'status', 'noteType', 'review'],
        properties: {
          id: safeId,
          /** <YYYY-MM-DD>_<label> (FRS §3.2). */
          folder: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}_[A-Za-z0-9._-]{1,60}$' },
          label: shortText,
          stagingDeployedOn: isoDate,
          buildLabel: shortText,
          status: { enum: ['incoming', 'on-staging', 'released', 'rolled-back'] },
          noteType: { enum: ['delta', 'cumulative'] },
          /** Parent release for a hotfix. */
          parent: safeId,
          jiraFixVersion: shortText,
          review: { enum: ['pending', 'approved'] },
        },
      },
    },
  },
} as const;

const deltaItem = {
  type: 'object',
  additionalProperties: false,
  required: ['category', 'description'],
  properties: {
    category: { enum: ['added', 'changed', 'deprecated', 'removed', 'fixed', 'security'] },
    description: { type: 'string', minLength: 1, maxLength: 2000 },
    module: shortText,
    screens: strings,
    requirementRefs: strings,
    bugRefs: strings,
  },
} as const;

export const deltaSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'releaseId', 'items'],
  properties: {
    schemaVersion,
    releaseId: safeId,
    items: { type: 'array', items: deltaItem },
    /** Unresolved items carried over from earlier releases. */
    carriedOver: { type: 'array', items: deltaItem, default: [] },
  },
} as const;

export const columnsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'mappings'],
  properties: {
    schemaVersion,
    mappings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['headerSignature', 'sheetType', 'columns'],
        properties: {
          /** SHA-256 of the normalised header row, so a known sheet layout is recognised again. */
          headerSignature: sha256,
          sheetType: { enum: ['test-cases', 'bugs'] },
          /** canonical field → sheet header. */
          columns: { type: 'object', minProperties: 1, additionalProperties: shortText },
        },
      },
    },
  },
} as const;

export const testCaseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'id', 'title', 'module', 'platforms', 'steps', 'priority', 'status'],
  properties: {
    schemaVersion,
    id: testCaseId,
    title: { type: 'string', minLength: 1, maxLength: 300 },
    module: shortText,
    platforms: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: ['web', 'android'] } },
    role,
    preconditions: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 1000 }, default: [] },
    testData: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 1000 }, default: [] },
    steps: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'expected'],
        properties: {
          action: { type: 'string', minLength: 1, maxLength: 2000 },
          expected: { type: 'string', maxLength: 2000 },
        },
      },
    },
    /** [inferred] P1 highest. Sheet import maps other scales onto this. */
    priority: { enum: ['P1', 'P2', 'P3', 'P4'] },
    tags: strings,
    requirementRefs: strings,
    releaseRefs: strings,
    bugRefs: strings,
    needsHuman: { type: 'boolean', default: false },
    /** Lifecycle (FR-06 US-TD-02 AC3). */
    status: { enum: ['draft', 'approved', 'automated', 'stale', 'retired'] },
    scriptRefs: { type: 'array', items: relPath, default: [] },
    history: {
      type: 'array',
      default: [],
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['at', 'by', 'change'],
        properties: { at: isoDateTime, by: shortText, change: { type: 'string', minLength: 1, maxLength: 2000 } },
      },
    },
  },
} as const;

export const accountsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'accounts'],
  properties: {
    schemaVersion,
    accounts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['alias', 'email', 'role', 'status', 'createdAt', 'source'],
        properties: {
          alias: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' },
          email: { type: 'string', format: 'email', maxLength: 254 },
          role,
          purpose: { type: 'string', maxLength: 500 },
          testCases: { type: 'array', items: testCaseId, default: [] },
          /** FR-13 US-TA-01 AC2. */
          status: { enum: ['proposed', 'approved', 'created', 'active', 'retired', 'rejected'] },
          /** Reference to the encrypted password in SecretStore; never the password (FR-13 AC4). */
          secretRef: { type: 'string', pattern: '^[a-z0-9][a-z0-9:._-]{0,79}$' },
          createdAt: isoDateTime,
          source: { enum: ['agent', 'manual'] },
        },
      },
    },
  },
} as const;

export const bugsLocalSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'bugs'],
  properties: {
    schemaVersion,
    bugs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'summary', 'steps', 'expected', 'actual', 'status', 'createdBy', 'createdAt'],
        properties: {
          id: safeId,
          summary: { type: 'string', minLength: 1, maxLength: 300 },
          steps: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1, maxLength: 2000 } },
          expected: longText,
          actual: longText,
          env: {
            type: 'object',
            additionalProperties: false,
            properties: { browser: shortText, device: shortText, appVersion: shortText, buildLabel: shortText },
          },
          releaseId: safeId,
          testCaseId,
          evidence: { type: 'array', items: relPath, default: [] },
          /** [inferred] */
          status: { enum: ['open', 'resolved', 'closed'] },
          createdBy: shortText,
          createdAt: isoDateTime,
        },
      },
    },
  },
} as const;

/**
 * Source pulls (FR-04 AC4/AC6; not in FRS §22, added at F1-05a): last pulls of `source/` with the
 * commits before/after and the changed files, the input of the Knowledge impact job (F3).
 */
export const sourceSyncSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'syncs'],
  properties: {
    schemaVersion,
    syncs: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['at', 'kind', 'repoUrl', 'branch', 'to', 'changeCount', 'changes', 'truncated'],
        properties: {
          at: isoDateTime,
          kind: { enum: ['clone', 'update', 'reclone'] },
          repoUrl: { type: 'string', minLength: 1, maxLength: 500 },
          branch: { type: 'string', minLength: 1, maxLength: 200 },
          /** Commit before the pull; absent for a first clone (or a re-clone whose old commit is gone). */
          from: { type: 'string', pattern: '^[0-9a-f]{40,64}$' },
          to: { type: 'string', pattern: '^[0-9a-f]{40,64}$' },
          /** Number of changed files (all files for a first clone without `from`). */
          changeCount: { type: 'integer', minimum: 0 },
          changes: {
            type: 'array',
            maxItems: 5000,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['status', 'path'],
              properties: { status: { enum: ['added', 'modified', 'deleted', 'type-changed'] }, path: relPath },
            },
          },
          /** True when changeCount exceeds the stored list. */
          truncated: { type: 'boolean' },
        },
      },
    },
  },
} as const;
