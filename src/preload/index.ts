// Sandboxed preload: exposes one invoke function restricted to allow-listed channels. No Node APIs leak.
import { contextBridge, ipcRenderer } from 'electron';
import { isChannel } from '../shared/channels';

const api = {
  invoke: (channel: string, payload?: unknown): Promise<unknown> =>
    isChannel(channel) ? ipcRenderer.invoke(channel, payload ?? {}) : Promise.reject(new Error(`IPC channel not allowed: ${channel}`)),
};

contextBridge.exposeInMainWorld('qawb', api);
export type QawbApi = typeof api;
