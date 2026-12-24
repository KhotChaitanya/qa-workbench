// workbench.yaml and app.yaml (FRS §22, FR-01, FR-13, FR-15, FR-17; design §3.2, §3.13).
import { androidPackage, host, httpUrl, role, schemaVersion, shortText, slug } from './common';
import { DEFAULT_EXCLUDES, EXCLUDE_PATTERN_SOURCE, MAX_EXCLUDE_LENGTH, MAX_EXCLUDES } from '../../../shared/sourceExcludes';

/** userData/config.json: app-private, never synced. Holds where the data folder is (FRS §3.2). */
export const appConfigSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'dataRoot'],
  properties: {
    schemaVersion,
    dataRoot: { type: 'string', minLength: 1, maxLength: 1000 },
    /** Project chosen in the top bar (FR-01 US-PM-02); per machine, reset when the data folder changes. */
    selectedProject: slug,
  },
} as const;

/** userData/ai.json: AI settings of this machine (F1-06a), never synced. */
export const aiConfigSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion'],
  properties: {
    schemaVersion,
    /** The claude program chosen in Settings (system file dialog); absent = automatic detection. */
    claudePath: { type: 'string', minLength: 1, maxLength: 1000 },
    /** The user accepted that ~/.claude/CLAUDE.md may apply to jobs where its exclusion is not verified (G-16). */
    personalInstructionsAccepted: { type: 'boolean' },
  },
} as const;

/** userData/jira.json: Jira site and account email of this machine (F1-06b); the token is in SecretStore. */
export const jiraConfigSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'siteUrl', 'email'],
  properties: {
    schemaVersion,
    siteUrl: { type: 'string', pattern: '^https://[^/?#@\\s]+$', maxLength: 300 },
    email: { type: 'string', minLength: 3, maxLength: 254 },
  },
} as const;

const hostList = { type: 'array', uniqueItems: true, items: host } as const;

export const workbenchSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'qaIdentity'],
  properties: {
    schemaVersion,
    qaIdentity: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'code'],
      properties: {
        name: shortText,
        /** Short code used in test-data prefixes (FR-17 AC3). */
        code: { type: 'string', pattern: '^[A-Za-z0-9]{2,8}$' },
      },
    },
    preferences: {
      type: 'object',
      additionalProperties: false,
      default: {},
      properties: {
        runMode: { enum: ['watch', 'fast'], default: 'watch' },
        slowMoMs: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
        otpTimeoutSec: { type: 'integer', minimum: 30, maximum: 1800, default: 300 },
        /** Fast-mode parallel workers (FR-08 AC3). */
        workers: { type: 'integer', minimum: 1, maximum: 16, default: 2 },
        /** Retries per mode (FR-09 US-RE-02 AC3). */
        retriesFast: { type: 'integer', minimum: 0, maximum: 3, default: 1 },
        retriesWatch: { type: 'integer', minimum: 0, maximum: 3, default: 0 },
        /** Runs whose traces/videos are kept per project (FRS §23, design §3.8). */
        retentionRuns: { type: 'integer', minimum: 5, maximum: 1000, default: 50 },
      },
    },
    /** Global production lists (BR-01, FR-15 AC10). */
    blockedDomains: { ...hostList, default: [] },
    blockedPackages: { type: 'array', uniqueItems: true, items: androidPackage, default: [] },
    /** Secret-file patterns kept out of every project's source/ checkout (FR-04 AC3a, F1-05b); agent configuration is always excluded on top. */
    sourceExcludes: {
      type: 'array',
      maxItems: MAX_EXCLUDES,
      uniqueItems: true,
      items: { type: 'string', minLength: 1, maxLength: MAX_EXCLUDE_LENGTH, pattern: EXCLUDE_PATTERN_SOURCE },
      default: [...DEFAULT_EXCLUDES],
    },
  },
} as const;

const webSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['baseUrls', 'allowedDomains', 'loginType', 'roles'],
  properties: {
    baseUrls: {
      type: 'object',
      minProperties: 1,
      propertyNames: { pattern: '^[a-z0-9-]{1,30}$' },
      additionalProperties: httpUrl,
    },
    allowedDomains: { ...hostList, minItems: 1 },
    thirdParty: { ...hostList, default: [] },
    loginType: { enum: ['password', 'otp', 'sso', 'custom'] },
    roles: { type: 'array', minItems: 1, uniqueItems: true, items: role },
    sessionTtlMin: { type: 'integer', minimum: 1, maximum: 10080, default: 60 },
    /** Login check (design §3.2): required unless loginType is custom. */
    loginCheckUrl: httpUrl,
    loggedInSelector: { type: 'string', minLength: 1, maxLength: 500 },
    sessionStorageAuth: { type: 'boolean', default: false },
    sessionMode: { enum: ['per-consumer', 'single-session'], default: 'per-consumer' },
    /** Low-privilege role used by Explore (FR-12). Must be one of roles (checked in code, F1-01b). */
    exploreRole: role,
  },
  if: { type: 'object', properties: { loginType: { enum: ['password', 'otp', 'sso'] } } },
  then: { required: ['loginCheckUrl', 'loggedInSelector'] },
} as const;

const androidSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['packageName', 'stagingCheck'],
  properties: {
    packageName: androidPackage,
    launchActivity: { type: 'string', pattern: '^[A-Za-z0-9_.$]+$' },
    /** Required, at least one check (FR-15 AC9, design §3.13). */
    stagingCheck: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        versionNamePattern: { type: 'string', minLength: 1, maxLength: 200 },
        /** On-launch check: an element that only staging builds show. [inferred shape] */
        launchCheck: {
          type: 'object',
          additionalProperties: false,
          required: ['selector'],
          properties: {
            selector: { type: 'string', minLength: 1, maxLength: 500 },
            text: { type: 'string', maxLength: 200 },
            timeoutSec: { type: 'integer', minimum: 1, maximum: 120, default: 15 },
          },
        },
      },
    },
    strictProxy: { type: 'boolean', default: false },
  },
} as const;

export const appSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'name', 'slug', 'platforms'],
  properties: {
    schemaVersion,
    name: shortText,
    slug,
    platforms: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: ['web', 'android'] } },
    archived: { type: 'boolean', default: false },
    web: webSchema,
    android: androidSchema,
    jira: {
      type: 'object',
      additionalProperties: false,
      required: ['projectKey', 'issueType'],
      properties: {
        projectKey: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}$' },
        issueType: shortText,
        componentMap: { type: 'object', additionalProperties: shortText, default: {} },
      },
    },
    source: {
      type: 'object',
      additionalProperties: false,
      required: ['repoUrl', 'branch'],
      properties: {
        repoUrl: { type: 'string', minLength: 1, maxLength: 500, pattern: '^(https://|git@|ssh://)' },
        branch: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\\s~^:?*\\[\\\\]+$' },
        lastCommit: { type: 'string', pattern: '^[0-9a-f]{7,64}$' },
      },
    },
    otp: {
      type: 'object',
      additionalProperties: false,
      properties: { emailPattern: { type: 'string', minLength: 1, maxLength: 200 } },
    },
  },
  allOf: [
    { if: { type: 'object', properties: { platforms: { type: 'array', contains: { const: 'web' } } } }, then: { required: ['web'] } },
    { if: { type: 'object', properties: { platforms: { type: 'array', contains: { const: 'android' } } } }, then: { required: ['android'] } },
  ],
} as const;
