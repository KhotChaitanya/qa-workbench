// Approval journal, proposals and run records (FRS §3.6, §22; design §3.4, §3.3).
import { isoDateTime, recordedHost, ITEM_TYPES, PROPOSAL_TYPES, relPath, safeId, schemaVersion, sha256, shortText, slug, testCaseId } from './common';

export const approvalSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'approvalId', 'itemType', 'itemId', 'contentHash', 'decision', 'by', 'at', 'files', 'state'],
  properties: {
    schemaVersion,
    approvalId: safeId,
    itemType: { enum: ITEM_TYPES },
    itemId: { type: 'string', minLength: 1, maxLength: 120 },
    contentHash: sha256,
    decision: { enum: ['approved', 'rejected'] },
    by: shortText,
    at: isoDateTime,
    note: { type: 'string', maxLength: 2000, default: '' },
    files: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['staged', 'to', 'sha256'],
        properties: {
          /** staged/<n> inside .approvals/<approvalId>/ (design §3.4). */
          staged: { type: 'string', pattern: '^staged/[0-9]{1,4}$' },
          /** Destination relative to the project folder. */
          to: relPath,
          sha256,
        },
      },
    },
    state: { enum: ['pending', 'applied'] },
  },
} as const;

export const proposalSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'id', 'type', 'jobId', 'createdAt', 'files', 'contentHash', 'status'],
  properties: {
    schemaVersion,
    id: safeId,
    type: { enum: PROPOSAL_TYPES },
    jobId: safeId,
    createdAt: isoDateTime,
    /** References to the inputs the job used (doc entry ids, release ids, test case ids, run ids). */
    inputs: { type: 'array', items: shortText, default: [] },
    /** Files of the proposal, relative to the proposal folder. */
    files: { type: 'array', minItems: 1, items: relPath },
    contentHash: sha256,
    status: { enum: ['pending-approval', 'approved', 'rejected', 'superseded'] },
  },
} as const;

export const runSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'runId', 'project', 'selection', 'mode', 'startedAt', 'guard', 'results'],
  properties: {
    schemaVersion,
    runId: safeId,
    project: slug,
    selection: {
      type: 'object',
      additionalProperties: false,
      required: ['testCaseIds'],
      properties: { testCaseIds: { type: 'array', minItems: 1, items: testCaseId }, tags: { type: 'array', items: shortText } },
    },
    mode: { enum: ['watch', 'fast'] },
    /** [inferred] run-level outcome; guard-unavailable stops a run (FRS §3.5). */
    status: { enum: ['running', 'completed', 'stopped', 'guard-unavailable', 'failed'], default: 'running' },
    releaseId: safeId,
    buildLabel: shortText,
    env: {
      type: 'object',
      additionalProperties: false,
      default: {},
      properties: { browser: shortText, device: shortText, appVersion: shortText },
    },
    startedAt: isoDateTime,
    endedAt: isoDateTime,
    reviewed: { type: 'boolean', default: false },
    guard: {
      type: 'object',
      additionalProperties: false,
      required: ['hostsContacted', 'blocked'],
      properties: {
        hostsContacted: { type: 'array', uniqueItems: true, items: recordedHost },
        blocked: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['host'],
            properties: {
              host: recordedHost,
              testCaseId,
              kind: { enum: ['navigation', 'subresource', 'websocket', 'connect'] },
              count: { type: 'integer', minimum: 1, default: 1 },
            },
          },
        },
      },
    },
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['testCaseId', 'status', 'durationMs', 'retries'],
        properties: {
          testCaseId,
          /** FR-09 US-RE-01 AC1. */
          status: { enum: ['passed', 'failed', 'blocked', 'skipped', 'flaky'] },
          durationMs: { type: 'integer', minimum: 0 },
          retries: { type: 'integer', minimum: 0, maximum: 10 },
          /** Evidence files relative to the run folder. */
          evidence: { type: 'array', items: relPath, default: [] },
          /** FR-09 US-RE-02 AC1. */
          triage: { enum: ['product-bug', 'test-bug', 'environment'] },
          bugRef: shortText,
        },
      },
    },
  },
} as const;
