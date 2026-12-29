// Data-file validation (C-01). All schemas are compiled once; validateData() returns typed data or
// readable errors. With useDefaults, missing optional fields that declare a default are filled in.
import Ajv2020 from 'ajv/dist/2020';
import addFormatsImport from 'ajv-formats';
import type { ErrorObject, ValidateFunction } from 'ajv';
import type { FromSchema, JSONSchema } from 'json-schema-to-ts';
import { aiConfigSchema, appConfigSchema, jiraConfigSchema, appSchema, workbenchSchema } from './project';
import { accountsSchema, bugsLocalSchema, columnsSchema, deltaSchema, docManifestSchema, releaseManifestSchema, sourceSyncSchema, testCaseSchema } from './content';
import { approvalSchema, proposalSchema, runSchema } from './records';
import { aiAnswersSchema, aiProfilesSchema, aiUsageSchema } from './ai';

export { SCHEMA_VERSION, ITEM_TYPES, PROPOSAL_TYPES } from './common';

export const SCHEMAS = {
  appConfig: appConfigSchema,
  aiConfig: aiConfigSchema,
  jiraConfig: jiraConfigSchema,
  aiProfiles: aiProfilesSchema,
  aiUsage: aiUsageSchema,
  aiAnswers: aiAnswersSchema,
  workbench: workbenchSchema,
  app: appSchema,
  docManifest: docManifestSchema,
  releaseManifest: releaseManifestSchema,
  delta: deltaSchema,
  columns: columnsSchema,
  testCase: testCaseSchema,
  accounts: accountsSchema,
  bugsLocal: bugsLocalSchema,
  approval: approvalSchema,
  proposal: proposalSchema,
  run: runSchema,
  sourceSync: sourceSyncSchema,
} as const;

export type DataKind = keyof typeof SCHEMAS;

// Each type is computed once per kind (an interface member), so generic code indexing it with K stays cheap.
type Out<S extends JSONSchema> = FromSchema<S, { parseIfThenElseKeywords: false }>;
type In<S extends JSONSchema> = FromSchema<S, { parseIfThenElseKeywords: false; keepDefaultedPropertiesOptional: true }>;

/** Data after validation: fields with a schema default are always present. */
export interface DataTypes {
  appConfig: Out<typeof appConfigSchema>;
  aiConfig: Out<typeof aiConfigSchema>;
  jiraConfig: Out<typeof jiraConfigSchema>;
  aiProfiles: Out<typeof aiProfilesSchema>;
  aiUsage: Out<typeof aiUsageSchema>;
  aiAnswers: Out<typeof aiAnswersSchema>;
  workbench: Out<typeof workbenchSchema>;
  app: Out<typeof appSchema>;
  docManifest: Out<typeof docManifestSchema>;
  releaseManifest: Out<typeof releaseManifestSchema>;
  delta: Out<typeof deltaSchema>;
  columns: Out<typeof columnsSchema>;
  testCase: Out<typeof testCaseSchema>;
  accounts: Out<typeof accountsSchema>;
  bugsLocal: Out<typeof bugsLocalSchema>;
  approval: Out<typeof approvalSchema>;
  proposal: Out<typeof proposalSchema>;
  run: Out<typeof runSchema>;
  sourceSync: Out<typeof sourceSyncSchema>;
}
/** Data accepted for writing: fields with a schema default may be omitted. */
export interface DataInputTypes {
  appConfig: In<typeof appConfigSchema>;
  aiConfig: In<typeof aiConfigSchema>;
  jiraConfig: In<typeof jiraConfigSchema>;
  aiProfiles: In<typeof aiProfilesSchema>;
  aiUsage: In<typeof aiUsageSchema>;
  aiAnswers: In<typeof aiAnswersSchema>;
  workbench: In<typeof workbenchSchema>;
  app: In<typeof appSchema>;
  docManifest: In<typeof docManifestSchema>;
  releaseManifest: In<typeof releaseManifestSchema>;
  delta: In<typeof deltaSchema>;
  columns: In<typeof columnsSchema>;
  testCase: In<typeof testCaseSchema>;
  accounts: In<typeof accountsSchema>;
  bugsLocal: In<typeof bugsLocalSchema>;
  approval: In<typeof approvalSchema>;
  proposal: In<typeof proposalSchema>;
  run: In<typeof runSchema>;
  sourceSync: In<typeof sourceSyncSchema>;
}
export type DataOf<K extends DataKind> = DataTypes[K];
export type DataInput<K extends DataKind> = DataInputTypes[K];

export interface SchemaError {
  /** JSON pointer of the offending value, "/" for the root. */
  path: string;
  message: string;
}
export type ValidationResult<K extends DataKind> = { ok: true; value: DataOf<K> } | { ok: false; errors: SchemaError[] };

// ajv-formats is CommonJS with a default export; normalise across bundler/Node interop.
const addFormats = ((addFormatsImport as unknown as { default?: typeof addFormatsImport }).default ?? addFormatsImport) as typeof addFormatsImport;

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, useDefaults: true });
addFormats(ajv, ['date', 'date-time', 'email', 'uri']);

const validators = Object.fromEntries(
  (Object.keys(SCHEMAS) as DataKind[]).map((k) => [k, ajv.compile(SCHEMAS[k])]),
) as Record<DataKind, ValidateFunction>;

function describe(e: ErrorObject): SchemaError {
  const path = e.instancePath || '/';
  const p = e.params as Record<string, unknown>;
  switch (e.keyword) {
    case 'additionalProperties':
      return { path, message: `unknown field "${String(p['additionalProperty'])}"` };
    case 'required':
      return { path, message: `missing field "${String(p['missingProperty'])}"` };
    case 'enum':
      return { path, message: `must be one of: ${(p['allowedValues'] as unknown[]).join(', ')}` };
    case 'const':
      return { path, message: `must be ${JSON.stringify(p['allowedValue'])}` };
    default:
      return { path, message: e.message ?? e.keyword };
  }
}

export function validateData<K extends DataKind>(kind: K, data: unknown): ValidationResult<K> {
  const v = validators[kind];
  if (v(data)) return { ok: true, value: data as DataOf<K> };
  // "if" errors only say a "then" branch failed; the real cause is reported separately.
  const errors = (v.errors ?? []).filter((e) => e.keyword !== 'if').map(describe);
  return { ok: false, errors };
}
