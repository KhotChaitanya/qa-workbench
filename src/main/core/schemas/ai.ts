// AI provider profiles, the usage ledger and the fallback answers (Universal AI design §3.8, §3.10, §3.4d).
// All three files live in userData and are never synced. "No value" is an absent optional field, as in
// the other data files.
import { isoDateTime, safeId, schemaVersion, shortText } from './common';

export const AI_KINDS = ['claude-code', 'openai-chat', 'openai-responses', 'gemini', 'anthropic'] as const;
export const API_KINDS = ['openai-chat', 'openai-responses', 'gemini', 'anthropic'] as const;
export const AUTH_HEADERS = ['bearer', 'api-key', 'x-api-key', 'x-goog-api-key', 'none'] as const;

/** `p` + 8 lowercase hex characters; fits the SecretStore reference pattern (G3 m9). */
export const PROFILE_ID_PATTERN = '^p[0-9a-f]{8}$';
const profileId = { type: 'string', pattern: PROFILE_ID_PATTERN } as const;

/** Model ids as providers write them: `gpt-x`, `openai/gpt-x` (OpenRouter), `llama3.3:70b` (Ollama), `models/gemini-x`. */
export const MODEL_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$';
const modelId = { type: 'string', pattern: MODEL_ID_PATTERN } as const;

/** scheme + host + optional port, as `new URL(x).origin` gives it. */
const origin = { type: 'string', maxLength: 300, pattern: '^https?://[^/?#@\\s]+$' } as const;

const lastTest = {
  type: 'object',
  additionalProperties: false,
  required: ['at', 'ok', 'message'],
  properties: {
    at: isoDateTime,
    /** Absent for a Claude Code test (a ClaudeStatus refresh, G3r M6). */
    origin,
    model: modelId,
    ok: { type: 'boolean' },
    message: { type: 'string', maxLength: 500 },
  },
} as const;

const qualification = {
  type: 'object',
  additionalProperties: false,
  required: ['at', 'model', 'evalVersion', 'passed', 'summary'],
  properties: {
    at: isoDateTime,
    model: { type: 'string', minLength: 1, maxLength: 200 },
    evalVersion: { type: 'integer', minimum: 1 },
    passed: { type: 'boolean' },
    summary: { type: 'string', maxLength: 2000 },
  },
} as const;

const aiProfile = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'kind'],
  properties: {
    id: profileId,
    name: shortText,
    kind: { enum: AI_KINDS },
    // API kinds only:
    preset: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' },
    baseUrl: { type: 'string', minLength: 1, maxLength: 500 },
    model: modelId,
    authHeader: { enum: AUTH_HEADERS },
    tokenField: { enum: ['max_completion_tokens', 'max_tokens'] },
    contextTokens: { type: 'integer', minimum: 16_384, maximum: 2_000_000 },
    maxOutputTokens: { type: 'integer', minimum: 256, maximum: 128_000 },
    reasoningEffort: { enum: ['low', 'medium', 'high'] },
    requestTimeoutS: { type: 'integer', minimum: 30, maximum: 900 },
    dailyTokenCap: { type: 'integer', minimum: 10_000, maximum: 1_000_000_000 },
    /** The origin whose data-sharing text the QA accepted; cleared when the origin changes. */
    privacyAcceptedOrigin: origin,
    // Claude Code only (G3r M7):
    dataSharingAcceptedAt: isoDateTime,
    /** Set by the first-start migration when the acceptance was carried over from earlier use (§3.9). */
    dataSharingCarriedOver: { type: 'boolean' },
    // Both:
    lastTest,
    qualification,
  },
  // Each branch pins `kind`, so no profile matches two branches (G3r m1).
  if: { properties: { kind: { const: 'claude-code' } } },
  then: {
    properties: {
      kind: { const: 'claude-code' },
      preset: false,
      baseUrl: false,
      model: false,
      authHeader: false,
      tokenField: false,
      contextTokens: false,
      maxOutputTokens: false,
      reasoningEffort: false,
      requestTimeoutS: false,
      dailyTokenCap: false,
      privacyAcceptedOrigin: false,
    },
  },
  else: {
    required: ['preset', 'baseUrl', 'model', 'authHeader', 'contextTokens', 'maxOutputTokens', 'requestTimeoutS'],
    properties: { kind: { enum: API_KINDS }, dataSharingAcceptedAt: false, dataSharingCarriedOver: false },
  },
} as const;

/** userData/ai-profiles.json (§3.8). "At most one claude-code profile" is checked in code (G3r m1). */
export const aiProfilesSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'profiles'],
  properties: {
    schemaVersion,
    /** Absent = AI off. */
    active: profileId,
    profiles: { type: 'array', maxItems: 50, items: aiProfile },
  },
} as const;

const tokens = { type: 'integer', minimum: 0 } as const;
const dayCounts = {
  type: 'object',
  additionalProperties: false,
  required: ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'requests'],
  properties: { inputTokens: tokens, cachedInputTokens: tokens, cacheWriteTokens: tokens, outputTokens: tokens, requests: tokens },
} as const;

/** userData/ai-usage.json (§3.10): per API profile, per local calendar day; 31 days kept. */
export const aiUsageSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'profiles'],
  properties: {
    schemaVersion,
    profiles: {
      type: 'object',
      propertyNames: profileId,
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['days'],
        properties: {
          days: { type: 'object', propertyNames: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, additionalProperties: dayCounts },
          lastQuota: {
            type: 'object',
            additionalProperties: false,
            required: ['at'],
            properties: { at: isoDateTime, resetsAt: isoDateTime },
          },
        },
      },
    },
  },
} as const;

/** Most proposals kept in ai-answers.json (the newest by `at`). */
export const AI_ANSWERS_MAX = 500;

/**
 * userData/ai-answers.json (§3.4d, G3r M2): per proposal id, the turns of its job that a provider fallback
 * model answered (the Anthropic refusal fallback). This machine only: proposal.json keeps its schema, which
 * older app versions share.
 */
export const aiAnswersSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'proposals'],
  properties: {
    schemaVersion,
    proposals: {
      type: 'object',
      maxProperties: AI_ANSWERS_MAX,
      propertyNames: safeId,
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['at', 'profileId', 'model', 'turns', 'fallbackTurns', 'answeredBy'],
        properties: {
          at: isoDateTime,
          profileId,
          /** The profile's model, which declined. */
          model: modelId,
          turns: { type: 'integer', minimum: 1 },
          fallbackTurns: { type: 'integer', minimum: 1 },
          /** Fallback model -> turns it answered. */
          answeredBy: { type: 'object', minProperties: 1, maxProperties: 20, propertyNames: modelId, additionalProperties: { type: 'integer', minimum: 1 } },
        },
      },
    },
  },
} as const;
