// Allow-listed IPC channels. The preload refuses every other channel name.
export const CHANNELS = ['app.info', 'dataFolder.status', 'dataFolder.choose', 'dataFolder.initialize', 'index.status', 'runtime.status', 'runtime.install', 'notifications.list', 'notifications.markRead', 'docs.pickAndUpload', 'disk.status', 'project.list', 'project.get', 'project.save', 'project.setArchived', 'project.select', 'project.validate', 'docs.list', 'docs.setCurrent', 'sheets.inspect', 'sheets.saveMapping', 'releases.list', 'releases.pickAndAdd', 'releases.setStatus', 'source.status', 'source.pull'] as const;
export type Channel = (typeof CHANNELS)[number];
export const isChannel = (c: unknown): c is Channel => typeof c === 'string' && (CHANNELS as readonly string[]).includes(c);
