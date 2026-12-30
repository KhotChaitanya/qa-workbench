// IPC contract (design §3.7). Channel names live in channels.ts (no dependencies, so the sandboxed
// preload can import them); payload schemas live here and are checked in the main process.
import { z } from 'zod';
import { AI_KINDS, API_KINDS, AUTH_HEADERS, EFFORTS, PROFILE_ID_PATTERN, TOKEN_FIELDS } from './aiKinds';
import type { Channel } from './channels';
import { LINK_TARGETS } from './links';

const empty = z.object({}).strict();

const workbenchForm = z
  .object({
    qaIdentity: z.object({ name: z.string().max(200), code: z.string().max(20) }).strict(),
    preferences: z
      .object({
        runMode: z.enum(['watch', 'fast']),
        slowMoMs: z.number().int(),
        otpTimeoutSec: z.number().int(),
        workers: z.number().int(),
        retriesFast: z.number().int(),
        retriesWatch: z.number().int(),
        retentionRuns: z.number().int(),
      })
      .strict(),
    blockedDomains: z.array(z.string().max(300)).max(500),
    blockedPackages: z.array(z.string().max(300)).max(500),
  })
  .strict();

const jiraView = z.object({ siteUrl: z.string().nullable(), email: z.string().nullable(), token: z.enum(['ok', 'missing', 'unreadable']), tokenProblem: z.string().nullable() });

/** The Claude Code card (F1-06a, G3r M6): never account details, only the sign-in state. */
const claudeCodeStatus = z.object({
  checkedAt: z.string(),
  binary: z.object({ path: z.string(), source: z.enum(['settings', 'install', 'ide', 'path']) }).nullable(),
  binaryProblem: z.string().nullable(),
  version: z.string().nullable(),
  versionState: z.enum(['ok', 'too-old', 'newer-than-tested', 'unknown']),
  auth: z.enum(['signed-in', 'signed-out', 'unknown']),
  authMethod: z.string().nullable(),
  personal: z.object({ exists: z.boolean(), exclusionVerified: z.boolean(), accepted: z.boolean() }),
  available: z.boolean(),
  blockers: z.array(z.string()),
  warnings: z.array(z.string()),
  min: z.string(),
  maxTested: z.string(),
});

// AI profiles (Universal AI design §3.8). Responses never hold a key, only whether one is stored; the
// main process builds every view field by field (src/main/aiIpc.ts).
const aiProfileId = z.string().regex(new RegExp(PROFILE_ID_PATTERN));
const aiKeyState = z.enum(['ok', 'missing', 'unreadable', 'not-needed']);
const aiStatus = z.object({
  checkedAt: z.string(),
  ready: z.boolean(),
  /** For Claude Code, model and host are null. */
  profile: z.object({ id: z.string(), name: z.string(), kind: z.enum(AI_KINDS), model: z.string().nullable(), host: z.string().nullable() }).nullable(),
  key: aiKeyState,
  blockers: z.array(z.string()),
  warnings: z.array(z.string()),
  lastQuota: z.object({ at: z.string(), resetsAt: z.string().nullable() }).nullable(),
  /** The daily token cap is reached; jobs wait until local midnight. */
  capReached: z.boolean(),
});
const aiLastTest = z.object({ at: z.string(), ok: z.boolean(), message: z.string(), origin: z.string().nullable(), model: z.string().nullable() });
const aiQualification = z.object({ at: z.string(), model: z.string(), evalVersion: z.number().int(), passed: z.boolean(), summary: z.string() });
const aiProfileView = z.union([
  z.object({
    id: z.string(),
    name: z.string(),
    kind: z.literal('claude-code'),
    active: z.boolean(),
    dataSharingAcceptedAt: z.string().nullable(),
    /** The acceptance was carried over from the use of Claude Code before AI profiles existed (§3.9). */
    dataSharingCarriedOver: z.boolean(),
    lastTest: aiLastTest.nullable(),
    qualification: aiQualification.nullable(),
  }),
  z.object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(API_KINDS),
    active: z.boolean(),
    preset: z.string(),
    baseUrl: z.string(),
    origin: z.string(),
    model: z.string(),
    authHeader: z.enum(AUTH_HEADERS),
    tokenField: z.enum(TOKEN_FIELDS).nullable(),
    contextTokens: z.number().int(),
    maxOutputTokens: z.number().int(),
    reasoningEffort: z.enum(EFFORTS).nullable(),
    requestTimeoutS: z.number().int(),
    dailyTokenCap: z.number().int().nullable(),
    /** The data-sharing text was accepted for exactly this origin. */
    privacyAccepted: z.boolean(),
    key: aiKeyState,
    keyProblem: z.string().nullable(),
    lastTest: aiLastTest.nullable(),
    qualification: aiQualification.nullable(),
  }),
]);
const aiProfilesView = z.union([
  z.object({ state: z.literal('ok'), active: z.string().nullable(), profiles: z.array(aiProfileView) }),
  z.object({ state: z.literal('damaged'), problem: z.string() }),
]);
const aiChange = z.union([z.object({ ok: z.literal(true), view: aiProfilesView }), z.object({ ok: z.literal(false), errors: z.array(z.string()) })]);
/** Test connection (UA-11): what was checked, plain language; `steps` for API profiles only. */
const aiTestStep = z.enum(['ok', 'failed', 'unknown']);
const aiTestReport = z.object({
  passed: z.boolean(),
  message: z.string(),
  steps: z.object({ reachable: aiTestStep, authenticated: aiTestStep, modelFound: aiTestStep, toolCalling: aiTestStep }).nullable(),
  answeredBy: z.string().nullable(),
  modelLimits: z.object({ maxInputTokens: z.number().int().nullable(), maxOutputTokens: z.number().int().nullable() }).nullable(),
  durationMs: z.number().int(),
});
/** `ok: false`: the test could not run (no key yet, profile gone). `notSaved`: it ran, but the profile changed meanwhile. */
const aiTestRun = z.union([
  z.object({ ok: z.literal(true), report: aiTestReport, notSaved: z.string().nullable(), view: aiProfilesView }),
  z.object({ ok: z.literal(false), errors: z.array(z.string()) }),
]);
/** The add-profile form's presets (UA-12), from the profiles store; `untested`: not yet run against the live service. */
const aiPresets = z.object({
  presets: z.array(
    z.object({
      kind: z.enum(API_KINDS),
      id: z.string(),
      label: z.string(),
      /** Empty for a custom address. */
      baseUrl: z.string(),
      /** The first is the default. */
      authHeaders: z.array(z.enum(AUTH_HEADERS)),
      tokenField: z.enum(TOKEN_FIELDS).nullable(),
      contextTokens: z.number().int(),
      maxOutputCap: z.number().int(),
      requestTimeoutS: z.number().int(),
      effort: z.boolean(),
      help: z.string(),
      models: z.array(z.string()),
      defaultModel: z.string().nullable(),
      untested: z.boolean(),
    }),
  ),
});
/** Profile fields only, strict: no key travels with them (keys: ai.profiles.setKey). Ranges and formats are checked in the main process. */
const aiProfileSave = z.union([
  z.object({ id: aiProfileId.optional(), kind: z.literal('claude-code'), name: z.string().max(300) }).strict(),
  z
    .object({
      id: aiProfileId.optional(),
      kind: z.enum(API_KINDS),
      name: z.string().max(300),
      preset: z.string().max(40),
      baseUrl: z.string().max(500).optional(),
      model: z.string().max(300),
      authHeader: z.enum(AUTH_HEADERS).optional(),
      tokenField: z.enum(TOKEN_FIELDS).optional(),
      contextTokens: z.number().int().optional(),
      maxOutputTokens: z.number().int().optional(),
      reasoningEffort: z.enum(EFFORTS).nullable().optional(),
      requestTimeoutS: z.number().int().optional(),
      dailyTokenCap: z.number().int().nullable().optional(),
    })
    .strict(),
]);
const slug = z.string().regex(/^[a-z0-9-]{1,40}$/);
const fileHash = z.string().regex(/^[a-f0-9]{64}$/).nullable();
const accountAlias = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
const accountsList = z.object({
  accounts: z.array(
    z.object({
      alias: z.string(),
      email: z.string(),
      role: z.string(),
      purpose: z.string().nullable(),
      testCases: z.array(z.string()),
      status: z.enum(['proposed', 'approved', 'created', 'active', 'retired', 'rejected']),
      source: z.enum(['agent', 'manual']),
      createdAt: z.string(),
      password: z.enum(['ok', 'missing', 'unreadable', 'none']),
    }),
  ),
  hash: z.string().nullable(),
  roles: z.array(z.string()),
});
const accountResult = z.union([z.object({ ok: z.literal(true), list: accountsList }), z.object({ ok: z.literal(false), conflict: z.boolean(), errors: z.array(z.string()) })]);
/** app.yaml as a plain object; its shape is checked by the data-file schema in the main process. */
const appObject = z.record(z.string(), z.unknown());
const problem = z.object({ path: z.string(), message: z.string() });
const docType = z.enum(['prd', 'frs', 'test-case-sheet', 'bug-sheet']);
const manifestEntry = z.object({
  id: z.string(),
  title: z.string(),
  module: z.string().optional(),
  version: z.string().optional(),
  date: z.string(),
  status: z.enum(['current', 'superseded']),
  supersedes: z.string().optional(),
  files: z.array(z.string()),
  hash: z.string(),
  uploadedBy: z.string(),
  uploadedAt: z.string(),
});
export type ManifestEntryDto = z.infer<typeof manifestEntry>;
export type DocTypeDto = z.infer<typeof docType>;
const sheetDocType = z.enum(['test-case-sheet', 'bug-sheet']);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const releaseView = z.object({
  id: z.string(),
  folder: z.string(),
  label: z.string(),
  stagingDeployedOn: z.string(),
  buildLabel: z.string().optional(),
  status: z.enum(['incoming', 'on-staging', 'released', 'rolled-back']),
  noteType: z.enum(['delta', 'cumulative']),
  parent: z.string().optional(),
  jiraFixVersion: z.string().optional(),
  review: z.enum(['pending', 'approved']),
  location: z.string(),
  files: z.array(z.string()),
});
export type ReleaseDto = z.infer<typeof releaseView>;
const caseStatus = z.enum(['draft', 'approved', 'automated', 'stale', 'retired']);
const caseId = z.string().regex(/^TC-[A-Z0-9]+-[A-Z0-9]+-[0-9]{3,}$/);
const caseText = (max: number) => z.string().min(1).max(max);
/** Fields the QA edits (F2-04b); limits follow the testCase schema, the main process checks the rest. */
const caseFields = z
  .object({
    title: caseText(300),
    module: caseText(200),
    platforms: z.array(z.enum(['web', 'android'])).min(1).max(2),
    role: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional(),
    preconditions: z.array(caseText(1000)).max(100),
    testData: z.array(caseText(1000)).max(100),
    steps: z.array(z.object({ action: caseText(2000), expected: z.string().max(2000) }).strict()).max(200),
    priority: z.enum(['P1', 'P2', 'P3', 'P4']),
    tags: z.array(caseText(200)).max(100),
    requirementRefs: z.array(caseText(200)).max(100),
    releaseRefs: z.array(caseText(200)).max(100),
    bugRefs: z.array(caseText(200)).max(100),
    needsHuman: z.boolean(),
  })
  .strict();
export type CaseFieldsDto = z.infer<typeof caseFields>;
/** Which sheet tab to import, and the platforms and module of new cases (F2-05a). */
const importRequest = z
  .object({
    slug,
    sheetId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
    tab: z.string().min(1).max(300),
    platforms: z.array(z.enum(['web', 'android'])).min(1).max(2),
    defaultModule: caseText(200),
  })
  .strict();
const jobStatus = z.enum(['queued', 'running', 'waiting-for-user', 'succeeded', 'failed', 'cancelled']);
const releaseAiKind = z.object({
  job: z
    .object({
      id: z.string(),
      status: jobStatus,
      error: z.string().nullable(),
      parked: z.object({ message: z.string(), until: z.string().nullable() }).nullable(),
      startedAt: z.string().nullable(),
      endedAt: z.string().nullable(),
      log: z.array(z.string()),
    })
    .nullable(),
  pending: z.array(z.object({ id: z.string(), createdAt: z.string(), files: z.array(z.string()), contentHash: z.string() })),
});
export type ReleaseAiKindDto = z.infer<typeof releaseAiKind>;
const docId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const qaIdentity = z.object({ name: z.string().trim().min(1).max(200), code: z.string().regex(/^[A-Za-z0-9]{2,8}$/) }).strict();
const candidateCheck = z.union([
  z.object({ ok: z.literal(true), state: z.enum(['missing', 'empty', 'existing']) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
const dataFolderStatus = z.object({
  defaultDataRoot: z.string(),
  dataRoot: z.string().nullable(),
  initialized: z.boolean(),
  qaIdentity: qaIdentity.nullable(),
  error: z.string().nullable(),
  warnings: z.array(
    z.union([
      z.object({ kind: z.literal('synced-folder'), provider: z.string() }),
      z.object({ kind: z.literal('claude-md'), path: z.string() }),
    ]),
  ),
  readOnly: z.object({ supportedVersion: z.number().int(), files: z.array(z.object({ relPath: z.string(), found: z.number().int() })) }).nullable(),
});
export type DataFolderStatusDto = z.infer<typeof dataFolderStatus>;

export const ipcSchemas = {
  'app.info': {
    request: empty,
    response: z.object({ version: z.string(), platform: z.string(), electron: z.string(), packaged: z.boolean(), sqlite: z.string(), dataFormat: z.number().int() }),
  },
  'dataFolder.status': { request: empty, response: dataFolderStatus },
  /** Opens the system folder picker. The main process remembers the chosen path for dataFolder.initialize. */
  'dataFolder.choose': {
    request: empty,
    response: z.union([z.object({ canceled: z.literal(true) }), z.object({ canceled: z.literal(false), path: z.string(), check: candidateCheck })]),
  },
  'runtime.status': {
    request: empty,
    response: z.object({
      state: z.enum(['ready', 'not-installed', 'outdated', 'broken']),
      runtimeVersion: z.string(),
      installedVersion: z.string().nullable(),
      nodeVersion: z.string().nullable(),
      problems: z.array(z.string()),
    }),
  },
  'runtime.install': { request: empty, response: z.object({ jobId: z.string() }) },
  /** Opens the system file dialog in the main process (the request names no path), stores the file and records it in the manifest (F1-02). */
  'docs.pickAndUpload': {
    request: z
      .object({
        slug,
        docType,
        title: z.string().max(200).optional(),
        module: z.string().max(200).optional(),
        version: z.string().max(200).optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        makeCurrent: z.boolean(),
      })
      .strict(),
    response: z.union([
      z.object({ cancelled: z.literal(true) }),
      z.object({ cancelled: z.literal(false), entry: manifestEntry, superseded: z.array(z.string()) }),
      z.object({ cancelled: z.literal(false), error: z.string() }),
    ]),
  },
  /** Manifests of the four document types; a damaged manifest is reported, not hidden. */
  'docs.list': {
    request: z.object({ slug }).strict(),
    response: z.record(docType, z.object({ entries: z.array(manifestEntry), error: z.string().nullable() })),
  },
  /** Makes a recorded document the current one of its module; the other current one(s) of that module become superseded. */
  'docs.setCurrent': {
    request: z.object({ slug, docType, id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/) }).strict(),
    response: z.union([z.object({ ok: z.literal(true), superseded: z.array(z.string()) }), z.object({ ok: z.literal(false), error: z.string() })]),
  },
  /** Tabs of an uploaded sheet: first rows, header row in use, saved or suggested column mapping, missing required fields (F1-03). */
  'sheets.inspect': {
    request: z.object({ slug, docType: sheetDocType, id: docId }).strict(),
    response: z.union([
      z.object({
        ok: z.literal(true),
        kind: z.enum(['test-cases', 'bugs']),
        tabs: z.array(
          z.object({
            name: z.string(),
            hidden: z.boolean(),
            rows: z.array(z.array(z.string())),
            headerRow: z.number().int(),
            headers: z.array(z.string()),
            saved: z.record(z.string(), z.string()).nullable(),
            suggested: z.record(z.string(), z.string()),
            missing: z.array(z.string()),
            knownRows: z.array(z.number().int()),
          }),
        ),
      }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
  },
  /** Saves the column mapping of one tab's header row in columns.yaml, keyed by the header signature (FR-02 US-DI-02). */
  'sheets.saveMapping': {
    request: z
      .object({
        slug,
        docType: sheetDocType,
        id: docId,
        tab: z.string().min(1).max(300),
        headerRow: z.number().int().min(0).max(9),
        columns: z.record(z.string().regex(/^[A-Za-z]{1,40}$/), z.string().max(200)),
      })
      .strict(),
    response: z.union([z.object({ ok: z.literal(true), missing: z.array(z.string()) }), z.object({ ok: z.literal(false), error: z.string() })]),
  },
  /** Releases of a project, newest staging date first; a damaged manifest is reported (F1-04). */
  'releases.list': {
    request: z.object({ slug }).strict(),
    response: z.object({ releases: z.array(releaseView), error: z.string().nullable() }),
  },
  /** Opens the system file dialog in the main process and records a release (FR-03 US-RN-01). */
  'releases.pickAndAdd': {
    request: z
      .object({
        slug,
        label: z.string().max(300),
        stagingDeployedOn: isoDay,
        buildLabel: z.string().max(300).optional(),
        status: z.enum(['incoming', 'on-staging', 'released']),
        noteType: z.enum(['delta', 'cumulative']),
        parent: docId.optional(),
        jiraFixVersion: z.string().max(300).optional(),
        confirmPrevious: z.boolean().optional(),
      })
      .strict(),
    response: z.union([
      z.object({ cancelled: z.literal(true) }),
      z.object({ cancelled: z.literal(false), release: releaseView, released: z.array(z.string()) }),
      z.object({ cancelled: z.literal(false), error: z.string() }),
    ]),
  },
  /** Status change; one release on staging (confirmPrevious releases the other); incoming moves out of _incoming/. */
  'releases.setStatus': {
    request: z
      .object({ slug, id: docId, status: z.enum(['on-staging', 'released', 'rolled-back']), stagingDeployedOn: isoDay.optional(), confirmPrevious: z.boolean().optional() })
      .strict(),
    response: z.union([z.object({ ok: z.literal(true), release: releaseView, released: z.array(z.string()) }), z.object({ ok: z.literal(false), error: z.string() })]),
  },
  /** Release AI jobs and pending proposals per release id (F2-03a, FR-03 US-RN-02). */
  'releases.ai.status': {
    request: z.object({ slug }).strict(),
    response: z.object({ releases: z.record(docId, z.object({ hasDelta: z.boolean(), hasImpact: z.boolean(), delta: releaseAiKind, impact: releaseAiKind })), error: z.string().nullable() }),
  },
  /** Starts "extract changes" (delta) or "propose test impact" (impact), or returns the job already active for it. */
  'releases.ai.start': {
    request: z.object({ slug, id: docId, kind: z.enum(['delta', 'impact']) }).strict(),
    response: z.union([z.object({ ok: z.literal(true), jobId: z.string() }), z.object({ ok: z.literal(false), error: z.string() })]),
  },
  /** Cancels a release AI job of this project. */
  'releases.ai.cancel': {
    request: z.object({ slug, jobId: z.uuid() }).strict(),
    response: z.object({ ok: z.boolean() }),
  },
  /** Starts a parked release AI job (usage limit) again as a fresh job. */
  'releases.ai.retry': {
    request: z.object({ slug, jobId: z.uuid() }).strict(),
    response: z.union([z.object({ ok: z.literal(true), jobId: z.string() }), z.object({ ok: z.literal(false), error: z.string() })]),
  },
  /** One release proposal for review: its file, whether it is intact, and the version approved now (F2-03b). */
  'releases.review.view': {
    request: z.object({ slug, kind: z.enum(['delta', 'impact']), proposalId: docId }).strict(),
    response: z.union([
      z.object({
        ok: z.literal(true),
        id: z.string(),
        kind: z.enum(['delta', 'impact']),
        releaseId: z.string(),
        releaseLabel: z.string(),
        createdAt: z.string(),
        status: z.enum(['pending-approval', 'approved', 'rejected', 'superseded']),
        contentHash: z.string(),
        file: z.string(),
        text: z.string(),
        intact: z.boolean(),
        approvedText: z.string().nullable(),
        /** Turns of the AI job answered by a provider fallback model (UA-12), from this machine's ai-answers.json. */
        fallback: z.object({ turns: z.number().int(), fallbackTurns: z.number().int(), warning: z.string() }).nullable(),
      }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
  },
  /** Approve or reject a release proposal; contentHash is the one shown to the QA ("changed since proposal"). */
  'releases.review.decide': {
    request: z
      .object({ slug, kind: z.enum(['delta', 'impact']), proposalId: docId, contentHash: z.string().regex(/^[0-9a-f]{64}$/), decision: z.enum(['approved', 'rejected']), note: z.string().max(2000).optional() })
      .strict(),
    response: z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), conflict: z.boolean(), error: z.string() })]),
  },
  /** Test cases of a project (F2-04a): valid cases by id, with the hash a status change quotes back, and unusable files. */
  'testCases.list': {
    request: z.object({ slug }).strict(),
    response: z.object({
      cases: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          module: z.string(),
          priority: z.enum(['P1', 'P2', 'P3', 'P4']),
          status: caseStatus,
          platforms: z.array(z.enum(['web', 'android'])),
          role: z.string().nullable(),
          tags: z.array(z.string()),
          requirementRefs: z.array(z.string()),
          releaseRefs: z.array(z.string()),
          needsHuman: z.boolean(),
          hash: z.string(),
        }),
      ),
      problems: z.array(z.object({ file: z.string(), error: z.string() })),
    }),
  },
  /** One case for the editor: its fields, status, history and the hash a save quotes back (F2-04b). */
  'testCases.get': {
    request: z.object({ slug, id: caseId }).strict(),
    response: z.union([
      z.object({
        ok: z.literal(true),
        id: z.string(),
        status: caseStatus,
        fields: caseFields,
        scriptRefs: z.array(z.string()),
        history: z.array(z.object({ at: z.string(), by: z.string(), change: z.string() })),
        hash: z.string(),
      }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
  },
  /** New draft case; the id is given by the app (TC-<APP>-<MODULE>-<NNN>, never reused). */
  'testCases.create': {
    request: z.object({ slug, fields: caseFields }).strict(),
    response: z.union([z.object({ ok: z.literal(true), id: z.string(), hash: z.string() }), z.object({ ok: z.literal(false), error: z.string() })]),
  },
  /** Save an edit if the case still has expectedHash; an approved/automated/stale case returns to draft. */
  'testCases.update': {
    request: z.object({ slug, id: caseId, expectedHash: z.string().regex(/^[0-9a-f]{64}$/), fields: caseFields }).strict(),
    response: z.union([z.object({ ok: z.literal(true), hash: z.string(), status: caseStatus }), z.object({ ok: z.literal(false), conflict: z.boolean(), error: z.string() })]),
  },
  /** Bulk approve, or reject (= retire with the note), each case with its own hash check (F2-04c, AC4). */
  'testCases.bulk': {
    request: z
      .object({ slug, to: z.enum(['approved', 'retired']), items: z.array(z.object({ id: caseId, expectedHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict()).min(1).max(500), note: z.string().max(1000).optional() })
      .strict(),
    response: z.union([
      z.object({ ok: z.literal(true), results: z.array(z.object({ id: z.string(), ok: z.boolean(), conflict: z.boolean(), error: z.string().nullable() })) }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
  },
  /** Plan of importing a mapped test-case sheet tab (F2-05a, AC1): per row create / update / unchanged / error, and the plan hash. */
  'testCases.importPreview': {
    request: importRequest,
    response: z.union([
      z.object({
        ok: z.literal(true),
        headerRow: z.number().int(),
        rows: z.array(
          z.object({
            row: z.number().int(),
            action: z.enum(['create', 'update', 'unchanged', 'error']),
            id: z.string().nullable(),
            title: z.string(),
            changes: z.array(z.string()),
            error: z.string().nullable(),
            warning: z.string().nullable(),
          }),
        ),
        counts: z.object({ create: z.number().int(), update: z.number().int(), unchanged: z.number().int(), error: z.number().int() }),
        planHash: z.string(),
      }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
  },
  /** Runs the import if the plan is still the one previewed (planHash); results per row. */
  'testCases.importApply': {
    request: importRequest.extend({ planHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
    response: z.union([
      z.object({
        ok: z.literal(true),
        results: z.array(z.object({ row: z.number().int(), id: z.string().nullable(), ok: z.boolean(), action: z.enum(['created', 'updated', 'unchanged']).nullable(), conflict: z.boolean(), error: z.string().nullable() })),
      }),
      z.object({ ok: z.literal(false), error: z.string() }),
    ]),
  },
  /** QA status change (FR-06 US-TD-02 AC3): approve, back to draft, retire; restore is retired -> draft. automated/stale are set by the app. */
  'testCases.transition': {
    request: z
      .object({ slug, id: caseId, to: z.enum(['approved', 'draft', 'retired']), expectedHash: z.string().regex(/^[0-9a-f]{64}$/), note: z.string().max(1000).optional() })
      .strict(),
    response: z.union([z.object({ ok: z.literal(true), hash: z.string() }), z.object({ ok: z.literal(false), conflict: z.boolean(), error: z.string() })]),
  },
  /** Source repository of a project: settings, last pull (commits, changed files, at most 300 listed) and the latest pull job (F1-05a). */
  'source.status': {
    request: z.object({ slug }).strict(),
    response: z.object({
      configured: z.object({ repoUrl: z.string(), branch: z.string() }).nullable(),
      present: z.boolean(),
      lastCommit: z.string().nullable(),
      lastSync: z
        .object({
          at: z.string(),
          kind: z.enum(['clone', 'update', 'reclone']),
          repoUrl: z.string(),
          branch: z.string(),
          from: z.string().optional(),
          to: z.string(),
          changeCount: z.number().int(),
          changes: z.array(z.object({ status: z.enum(['added', 'modified', 'deleted', 'type-changed']), path: z.string() })),
          truncated: z.boolean(),
        })
        .nullable(),
      recordError: z.string().nullable(),
      job: z
        .object({
          id: z.string(),
          status: z.enum(['queued', 'running', 'waiting-for-user', 'succeeded', 'failed', 'cancelled']),
          progress: z.number().nullable(),
          error: z.string().nullable(),
          startedAt: z.string().nullable(),
          endedAt: z.string().nullable(),
          log: z.array(z.string()),
        })
        .nullable(),
      recloneSuggested: z.boolean(),
    }),
  },
  /** Starts a pull job (clone, or fetch + fast-forward); reclone replaces source/ after the QA confirmed (FR-04). */
  'source.pull': {
    request: z.object({ slug, reclone: z.boolean() }).strict(),
    response: z.union([z.object({ ok: z.literal(true), jobId: z.string() }), z.object({ ok: z.literal(false), error: z.string() })]),
  },
  /** Files kept out of every source/ checkout (F1-05b, FR-04 AC3a): the editable list, the always-excluded agent configuration, the defaults, and workbench.yaml's hash. */
  'source.excludes': {
    request: empty,
    response: z.object({ patterns: z.array(z.string()), fixed: z.array(z.string()), defaults: z.array(z.string()), hash: z.string().nullable() }),
  },
  /** Saves the editable list if workbench.yaml is unchanged since source.excludes; each pattern is checked in the main process. */
  'source.saveExcludes': {
    request: z.object({ patterns: z.array(z.string().max(200)).max(200), expectedHash: z.string().nullable() }).strict(),
    response: z.union([
      z.object({ ok: z.literal(true), hash: z.string().nullable() }),
      z.object({ ok: z.literal(false), conflict: z.boolean(), errors: z.array(z.string()) }),
    ]),
  },
  /** Status of the active AI profile (Universal AI §2.1, §3.8, G3r M6): ready, blockers in fix order, warnings, key state (never the key), last quota. refresh re-runs the Claude Code checks. */
  'ai.status': { request: z.object({ refresh: z.boolean() }).strict(), response: aiStatus },
  /** The Claude Code card (F1-06a): binary, version range, sign-in state (never account details), personal instructions (G-16). refresh re-runs the checks. */
  'ai.claudeCode.status': { request: z.object({ refresh: z.boolean() }).strict(), response: claudeCodeStatus },
  /** auto=false: the main process shows the system file dialog to choose the claude program; auto=true: back to automatic detection. */
  'ai.chooseBinary': {
    request: z.object({ auto: z.boolean() }).strict(),
    response: z.union([z.object({ ok: z.literal(true), status: claudeCodeStatus }), z.object({ ok: z.literal(false), cancelled: z.boolean(), error: z.string().nullable() })]),
  },
  /** G-16: the user accepts (or withdraws) that ~/.claude/CLAUDE.md may apply to jobs where its exclusion is not verified. */
  'ai.setPersonalInstructions': { request: z.object({ accepted: z.boolean() }).strict(), response: claudeCodeStatus },
  /** AI profiles (§3.8): settings, key state and data-sharing acceptance; never a key. */
  'ai.profiles.list': { request: empty, response: aiProfilesView },
  'ai.profiles.presets': { request: empty, response: aiPresets },
  /** Adds (no id) or edits a profile. A changed origin deletes the old key and clears the acceptance and the last test (G3 B4). */
  'ai.profiles.save': { request: aiProfileSave, response: aiChange },
  /** Write-only (G3 M3): stored in SecretStore under the profile's current origin; at most 4096 characters after trimming (checked in main); the response holds only the key state. */
  'ai.profiles.setKey': { request: z.object({ id: aiProfileId, key: z.string().max(8192) }).strict(), response: aiChange },
  'ai.profiles.clearKey': { request: z.object({ id: aiProfileId }).strict(), response: aiChange },
  /** The Claude Code profile cannot be removed. */
  'ai.profiles.remove': { request: z.object({ id: aiProfileId }).strict(), response: aiChange },
  /** Makes a profile active, or turns AI off (null); refused without the profile's data-sharing acceptance (§2.1, G3r B2). */
  'ai.profiles.activate': { request: z.object({ id: aiProfileId.nullable() }).strict(), response: aiChange },
  /** Records the data-sharing acceptance: for an API profile, origin must equal its current origin; Claude Code by id only (G3r M7). */
  'ai.profiles.acceptPrivacy': { request: z.object({ id: aiProfileId, origin: z.string().max(300).optional() }).strict(), response: aiChange },
  /** Reset AI settings (§3.8, G3 m9): deletes ai-profiles.json and every stored AI key; Claude Code comes back inactive and not accepted. The renderer asks for a confirmation first. */
  'ai.profiles.reset': { request: empty, response: aiProfilesView },
  /** Test connection (UA-11): one ping request for an API profile, a status refresh for Claude Code. */
  'ai.profiles.test': { request: z.object({ id: aiProfileId }).strict(), response: aiTestRun },
  /** workbench.yaml as a Settings form (F1-06b, FR-17 AC3) and its hash. */
  'settings.get': { request: empty, response: z.object({ form: workbenchForm, hash: z.string().nullable() }) },
  /** Saves the form if workbench.yaml is unchanged since settings.get; the main process normalises and validates. */
  'settings.save': {
    request: z.object({ form: workbenchForm, expectedHash: z.string().nullable() }).strict(),
    response: z.union([
      z.object({ ok: z.literal(true), hash: z.string().nullable(), form: workbenchForm }),
      z.object({ ok: z.literal(false), conflict: z.boolean(), errors: z.array(z.string()) }),
    ]),
  },
  /** Jira site, email and whether a token is stored (never the token) (F1-06b, FR-17 AC2). */
  'jira.get': { request: empty, response: jiraView },
  /** Site and email; token only when a new one is entered (write-only, kept in SecretStore). */
  'jira.save': {
    request: z.object({ siteUrl: z.string().max(300), email: z.string().max(254), token: z.string().max(2000).optional() }).strict(),
    response: z.union([z.object({ ok: z.literal(true), view: jiraView }), z.object({ ok: z.literal(false), errors: z.array(z.string()) })]),
  },
  'jira.clear': { request: empty, response: jiraView },
  /** GET /rest/api/3/myself from the main process; only the display name comes back. */
  'jira.test': { request: empty, response: z.union([z.object({ ok: z.literal(true), displayName: z.string().nullable() }), z.object({ ok: z.literal(false), error: z.string() })]) },
  /**
   * Opens one of the fixed addresses in links.ts in the browser (About tab; "Check for new release" is FR-17 AC4).
   * The request names only a key from the list; the main process looks up the address.
   */
  'app.openLink': {
    request: z.object({ target: z.enum(LINK_TARGETS) }).strict(),
    response: z.union([z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), error: z.string() }).strict()]),
  },
  /** Test-account registry of a project (F1-07, FR-13): accounts and whether a password is stored (never the password). */
  'accounts.list': { request: z.object({ slug }).strict(), response: accountsList },
  /** Manual account (FR-13 AC5): stored `active`; the password goes to SecretStore only. */
  'accounts.add': {
    request: z
      .object({
        slug,
        expectedHash: fileHash,
        account: z.object({ alias: z.string().max(100).optional(), email: z.string().max(300), role: z.string().max(100), purpose: z.string().max(1000).optional(), password: z.string().max(1000) }).strict(),
      })
      .strict(),
    response: accountResult,
  },
  'accounts.edit': {
    request: z.object({ slug, expectedHash: fileHash, alias: accountAlias, email: z.string().max(300), purpose: z.string().max(1000) }).strict(),
    response: accountResult,
  },
  /** New or re-entered password (FR-13 AC4); write-only. */
  'accounts.setPassword': { request: z.object({ slug, expectedHash: fileHash, alias: accountAlias, password: z.string().max(1000) }).strict(), response: accountResult },
  'accounts.retire': { request: z.object({ slug, expectedHash: fileHash, alias: accountAlias }).strict(), response: accountResult },
  /** Projects (F1-01a): every project incl. archived ones, unusable project folders, and the remembered selection. */
  'project.list': {
    request: empty,
    response: z.object({
      projects: z.array(z.object({ slug: z.string(), name: z.string(), platforms: z.array(z.enum(['web', 'android'])), archived: z.boolean() })),
      problems: z.array(z.object({ slug: z.string(), error: z.string() })),
      selected: z.string().nullable(),
    }),
  },
  /** app.yaml as an object, and its hash (quoted back by project.save on edit). */
  'project.get': { request: z.object({ slug }).strict(), response: z.object({ app: appObject, hash: z.string() }) },
  /** Create (no expectedHash) or edit (expectedHash from project.get). The main process validates app.yaml (design §3.7). */
  'project.save': {
    request: z.union([
      z.object({ mode: z.literal('create'), app: appObject }).strict(),
      z.object({ mode: z.literal('update'), slug, app: appObject, expectedHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    ]),
    response: z.union([
      z.object({ ok: z.literal(true), slug: z.string(), hash: z.string(), warnings: z.array(problem) }),
      z.object({ ok: z.literal(false), errors: z.array(problem), warnings: z.array(problem).optional() }),
    ]),
  },
  /** "Validate" (FR-01 AC6): all rules; with reach, a GET of each staging URL (no redirects followed) once the rules pass. */
  'project.validate': {
    request: z.object({ slug: slug.nullable(), app: appObject, reach: z.boolean() }).strict(),
    response: z.object({
      errors: z.array(problem),
      warnings: z.array(problem),
      reachability: z.array(z.object({ name: z.string(), url: z.string(), ok: z.boolean(), status: z.number().int().optional(), error: z.string().optional() })),
    }),
  },
  'project.setArchived': { request: z.object({ slug, archived: z.boolean() }).strict(), response: z.object({ ok: z.literal(true) }) },
  'project.select': { request: z.object({ slug: slug.nullable() }).strict(), response: z.object({ ok: z.literal(true) }) },
  /** Free space on the data folder's disk: low < 2 GB (warning), critical < 500 MB (runs refused). */
  'disk.status': { request: empty, response: z.object({ free: z.number().nullable(), level: z.enum(['ok', 'low', 'critical']) }) },
  'notifications.list': {
    request: empty,
    response: z.object({
      unread: z.number().int(),
      items: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(['input-needed', 'job-failed', 'job-finished', 'approval-pending', 'problem']),
          title: z.string(),
          body: z.string(),
          project: z.string().nullable(),
          jobId: z.string().nullable(),
          createdAt: z.string(),
          read: z.boolean(),
          resolved: z.boolean(),
        }),
      ),
    }),
  },
  /** Marks these entries read; all of them when ids is omitted. */
  'notifications.markRead': {
    request: z.object({ ids: z.array(z.uuid()).max(500).optional() }).strict(),
    response: z.object({ unread: z.number().int() }),
  },
  'index.status': {
    request: empty,
    response: z.object({
      state: z.enum(['not-open', 'syncing', 'ready', 'error']),
      error: z.string().nullable(),
      stats: z.object({ projects: z.number(), testCases: z.number(), runs: z.number(), problems: z.number(), lastSyncAt: z.string().nullable() }).nullable(),
      lastSync: z.object({ scanned: z.number(), added: z.number(), updated: z.number(), removed: z.number(), rebuilt: z.boolean(), ms: z.number() }).nullable(),
    }),
  },
  /** dataRoot must be the default folder or one returned by dataFolder.choose in this session. */
  'dataFolder.initialize': {
    request: z.object({ dataRoot: z.string().min(1).max(4096), qaIdentity: qaIdentity.optional() }).strict(),
    response: z.union([z.object({ ok: z.literal(true), status: dataFolderStatus }), z.object({ ok: z.literal(false), reason: z.string() })]),
  },
} as const satisfies Record<Channel, { request: z.ZodType; response: z.ZodType }>;

export type IpcRequest<C extends Channel> = z.infer<(typeof ipcSchemas)[C]['request']>;
export type IpcResponse<C extends Channel> = z.infer<(typeof ipcSchemas)[C]['response']>;
