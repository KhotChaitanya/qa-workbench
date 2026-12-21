// Synced-folder detection (FRS §3.2 AC, design §4 row 19): atomic renames and file locks are unreliable
// in OneDrive, Dropbox, iCloud Drive and similar folders, so the app warns. Pure: the platform, path
// library, environment and an exists() probe are passed in, so Windows paths are testable on macOS.
import path from 'node:path';

export type SyncProvider = 'iCloud Drive' | 'OneDrive' | 'Dropbox' | 'Google Drive' | 'Box' | 'cloud storage';

export interface PlatformEnv {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
  exists: (p: string) => Promise<boolean>;
}

export const pathFor = (platform: NodeJS.Platform): path.PlatformPath => (platform === 'win32' ? path.win32 : path.posix);

/** True when child is parent or inside it. Case-insensitive on Windows and macOS (default file systems). */
export function isUnder(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const p = pathFor(platform);
  const fold = (s: string) => (platform === 'linux' ? s : s.toLowerCase());
  const rel = p.relative(fold(p.resolve(parent)), fold(p.resolve(child)));
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

/** Folders from dir up to the file-system root, dir first. */
export function ancestors(dir: string, platform: NodeJS.Platform): string[] {
  const p = pathFor(platform);
  const out: string[] = [];
  for (let d = p.resolve(dir); ; d = p.dirname(d)) {
    out.push(d);
    if (p.dirname(d) === d) return out;
  }
}

const CLOUD_STORAGE_PREFIXES: [string, SyncProvider][] = [
  ['onedrive', 'OneDrive'],
  ['dropbox', 'Dropbox'],
  ['googledrive', 'Google Drive'],
  ['box', 'Box'],
];

/** realPath must already be resolved (symlinks followed). Returns the provider or null. */
export async function detectSyncedFolder(realPath: string, e: PlatformEnv): Promise<SyncProvider | null> {
  const p = pathFor(e.platform);
  const under = (parent: string) => isUnder(realPath, parent, e.platform);

  if (e.platform === 'darwin') {
    if (under(p.join(e.home, 'Library', 'Mobile Documents'))) return 'iCloud Drive';
    const cloud = p.join(e.home, 'Library', 'CloudStorage');
    if (under(cloud)) {
      const first = p.relative(cloud, realPath).split(p.sep)[0]?.toLowerCase() ?? '';
      return CLOUD_STORAGE_PREFIXES.find(([prefix]) => first.startsWith(prefix))?.[1] ?? 'cloud storage';
    }
    // iCloud "Desktop & Documents Folders": both folders are synced when this marker exists. [inferred]
    if ((under(p.join(e.home, 'Documents')) || under(p.join(e.home, 'Desktop'))) &&
      (await e.exists(p.join(e.home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents')))) return 'iCloud Drive';
  }

  if (e.platform === 'win32') {
    for (const k of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
      const v = e.env[k];
      if (v && under(v)) return 'OneDrive';
    }
    if (under(p.join(e.home, 'iCloudDrive'))) return 'iCloud Drive';
  }

  // Any platform: well-known folder names under home, then Dropbox's marker file in an ancestor.
  for (const [name, provider] of [['Dropbox', 'Dropbox'], ['OneDrive', 'OneDrive'], ['Google Drive', 'Google Drive'], ['Box', 'Box']] as const) {
    if (under(p.join(e.home, name))) return provider;
  }
  for (const dir of ancestors(realPath, e.platform)) {
    if (await e.exists(p.join(dir, '.dropbox'))) return 'Dropbox';
  }
  return null;
}
