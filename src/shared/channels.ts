// Allow-listed IPC channels. The preload refuses every other channel name.
export const CHANNELS = ['app.info'] as const;
export type Channel = (typeof CHANNELS)[number];
export const isChannel = (c: unknown): c is Channel => typeof c === 'string' && (CHANNELS as readonly string[]).includes(c);
