// utilityProcess entry for the production guard (C-09a, design §3.3). Built as out/main/guardWorker.js.
// The listeners live only in this process: if it dies they vanish and browsers fail closed (S-06 f).
// Also runs under a plain Node fork (process.send), which the built-worker smoke test uses.
import { GuardCore } from './core/guard/guardCore';
import { handleGuardRequest, type GuardMessage, type GuardReply } from './core/guard/protocol';

const core = new GuardCore();

const parentPort = (process as { parentPort?: Electron.ParentPort }).parentPort;
const reply: (r: GuardReply) => void = parentPort ? (r) => parentPort.postMessage(r) : (r) => process.send?.(r);

async function onMessage(m: GuardMessage): Promise<void> {
  try {
    reply({ id: m.id, ok: true, result: await handleGuardRequest(core, m.req) });
  } catch (err) {
    reply({ id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

if (parentPort) parentPort.on('message', (e: Electron.MessageEvent) => void onMessage(e.data as GuardMessage));
else process.on('message', (m) => void onMessage(m as GuardMessage));
// Without a parent the guard has no one to answer to; it must not keep listening on its own.
if (!parentPort) process.on('disconnect', () => process.exit(0));
