// AI provider kinds and profile ids (Universal AI design §3.8). No dependencies: the data-file schema,
// the profiles store and the IPC contract (main, preload and renderer) all use these lists.
export const AI_KINDS = ['claude-code', 'openai-chat', 'openai-responses', 'gemini', 'anthropic'] as const;
export const API_KINDS = ['openai-chat', 'openai-responses', 'gemini', 'anthropic'] as const;
export const AUTH_HEADERS = ['bearer', 'api-key', 'x-api-key', 'x-goog-api-key', 'none'] as const;
export const TOKEN_FIELDS = ['max_completion_tokens', 'max_tokens'] as const;
export const EFFORTS = ['low', 'medium', 'high'] as const;

/** `p` + 8 lowercase hex characters; fits the SecretStore reference pattern (G3 m9). */
export const PROFILE_ID_PATTERN = '^p[0-9a-f]{8}$';

/** Ranges of the profile settings, checked by the profiles store; its error texts name them (UA-12). */
export const PROFILE_LIMITS = {
  contextMin: 16_384,
  contextMax: 2_000_000,
  outputMin: 256,
  timeoutMinS: 30,
  timeoutMaxS: 900,
  capMin: 10_000,
  capMax: 1_000_000_000,
} as const;

/** The output limit a profile gets when none is set: 32 768, but never more than the provider allows or a quarter of the context (a 32k local model gets 8 192). */
export function defaultOutputTokens(contextTokens: number, maxOutputCap: number): number {
  return Math.min(32_768, maxOutputCap, Math.max(PROFILE_LIMITS.outputMin, Math.floor(contextTokens / 4)));
}
