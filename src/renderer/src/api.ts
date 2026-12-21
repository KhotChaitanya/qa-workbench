// Typed wrapper over the preload bridge. Responses are validated again on this side.
import type { Channel } from '../../shared/channels';
import { ipcSchemas, type IpcRequest, type IpcResponse } from '../../shared/ipc';

export async function invoke<C extends Channel>(channel: C, req: IpcRequest<C>): Promise<IpcResponse<C>> {
  const raw = await window.qawb.invoke(channel, req);
  return ipcSchemas[channel].response.parse(raw) as IpcResponse<C>;
}
