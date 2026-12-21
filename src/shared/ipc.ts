// IPC contract (design §3.7). Channel names live in channels.ts (no dependencies, so the sandboxed
// preload can import them); payload schemas live here and are checked in the main process.
import { z } from 'zod';
import type { Channel } from './channels';

export const ipcSchemas = {
  'app.info': {
    request: z.object({}).strict(),
    response: z.object({ version: z.string(), platform: z.string(), electron: z.string(), packaged: z.boolean(), sqlite: z.string() }),
  },
} as const satisfies Record<Channel, { request: z.ZodType; response: z.ZodType }>;

export type IpcRequest<C extends Channel> = z.infer<(typeof ipcSchemas)[C]['request']>;
export type IpcResponse<C extends Channel> = z.infer<(typeof ipcSchemas)[C]['response']>;
