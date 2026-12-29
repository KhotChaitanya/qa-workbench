// AI provider kinds and profile ids (Universal AI design §3.8). No dependencies: the data-file schema,
// the profiles store and the IPC contract (main, preload and renderer) all use these lists.
export const AI_KINDS = ['claude-code', 'openai-chat', 'openai-responses', 'gemini', 'anthropic'] as const;
export const API_KINDS = ['openai-chat', 'openai-responses', 'gemini', 'anthropic'] as const;
export const AUTH_HEADERS = ['bearer', 'api-key', 'x-api-key', 'x-goog-api-key', 'none'] as const;
export const TOKEN_FIELDS = ['max_completion_tokens', 'max_tokens'] as const;
export const EFFORTS = ['low', 'medium', 'high'] as const;

/** `p` + 8 lowercase hex characters; fits the SecretStore reference pattern (G3 m9). */
export const PROFILE_ID_PATTERN = '^p[0-9a-f]{8}$';
