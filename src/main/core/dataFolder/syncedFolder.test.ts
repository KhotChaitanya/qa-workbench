import { describe, expect, it } from 'vitest';
import { findStrayClaudeMd } from './claudeMd';
import { ancestors, detectSyncedFolder, isUnder, type PlatformEnv } from './syncedFolder';

const win = (env: Record<string, string> = {}, existing: string[] = []): PlatformEnv => ({
  platform: 'win32', home: 'C:\\Users\\asha', env, exists: async (p) => existing.map((x) => x.toLowerCase()).includes(p.toLowerCase()),
});
const mac = (existing: string[] = []): PlatformEnv => ({ platform: 'darwin', home: '/Users/asha', env: {}, exists: async (p) => existing.includes(p) });

describe('isUnder / ancestors', () => {
  it('is case-insensitive on Windows and macOS, case-sensitive on Linux', () => {
    expect(isUnder('c:\\users\\ASHA\\x', 'C:\\Users\\asha', 'win32')).toBe(true);
    expect(isUnder('/users/ASHA/x', '/Users/asha', 'darwin')).toBe(true);
    expect(isUnder('/home/ASHA/x', '/home/asha', 'linux')).toBe(false);
    expect(isUnder('C:\\Users\\ashaX', 'C:\\Users\\asha', 'win32')).toBe(false);
  });
  it('lists ancestors up to the root', () => {
    expect(ancestors('C:\\a\\b', 'win32')).toEqual(['C:\\a\\b', 'C:\\a', 'C:\\']);
    expect(ancestors('/a/b', 'darwin')).toEqual(['/a/b', '/a', '/']);
  });
});

describe('detectSyncedFolder: Windows', () => {
  it('OneDrive from the OneDrive variables, including Known Folder Move paths', async () => {
    const e = win({ OneDrive: 'C:\\Users\\asha\\OneDrive - Contoso', OneDriveConsumer: 'C:\\Users\\asha\\OneDrive' });
    expect(await detectSyncedFolder('C:\\Users\\asha\\OneDrive - Contoso\\Documents\\QA', e)).toBe('OneDrive');
    expect(await detectSyncedFolder('c:\\users\\asha\\onedrive\\qa', e)).toBe('OneDrive');
  });
  it('iCloud Drive and Dropbox (marker file in an ancestor)', async () => {
    expect(await detectSyncedFolder('C:\\Users\\asha\\iCloudDrive\\QA', win())).toBe('iCloud Drive');
    expect(await detectSyncedFolder('D:\\Sync\\Team\\QA', win({}, ['D:\\Sync\\.dropbox']))).toBe('Dropbox');
  });
  it('plain folders are not reported', async () => {
    expect(await detectSyncedFolder('C:\\Users\\asha\\QA-Workbench', win({ OneDrive: 'C:\\Users\\asha\\OneDrive' }))).toBeNull();
    expect(await detectSyncedFolder('D:\\QA', win())).toBeNull();
  });
});

describe('detectSyncedFolder: macOS', () => {
  it('iCloud Drive, File Provider cloud storage and Dropbox', async () => {
    expect(await detectSyncedFolder('/Users/asha/Library/Mobile Documents/com~apple~CloudDocs/QA', mac())).toBe('iCloud Drive');
    expect(await detectSyncedFolder('/Users/asha/Library/CloudStorage/GoogleDrive-asha@x.com/My Drive/QA', mac())).toBe('Google Drive');
    expect(await detectSyncedFolder('/Users/asha/Library/CloudStorage/OneDrive-Contoso/QA', mac())).toBe('OneDrive');
    expect(await detectSyncedFolder('/Users/asha/Library/CloudStorage/pCloud/QA', mac())).toBe('cloud storage');
    expect(await detectSyncedFolder('/Users/asha/Dropbox/QA', mac())).toBe('Dropbox');
  });
  it('Documents/Desktop only when iCloud Desktop & Documents is on', async () => {
    const marker = '/Users/asha/Library/Mobile Documents/com~apple~CloudDocs/Documents';
    expect(await detectSyncedFolder('/Users/asha/Documents/QA', mac([marker]))).toBe('iCloud Drive');
    expect(await detectSyncedFolder('/Users/asha/Documents/QA', mac())).toBeNull();
    expect(await detectSyncedFolder('/Users/asha/QA-Workbench', mac([marker]))).toBeNull();
  });
});

describe('findStrayClaudeMd', () => {
  it('finds CLAUDE.md variants in .jobs, the data root and its ancestors, but not the personal file', async () => {
    const files = [
      '/Users/asha/QA-Workbench/.jobs/CLAUDE.local.md',
      '/Users/asha/QA-Workbench/CLAUDE.md',
      '/Users/asha/CLAUDE.md',
      '/Users/.claude/CLAUDE.md',
      '/Users/asha/.claude/CLAUDE.md', // personal: excluded
      '/Users/asha/QA-Workbench/apps/demo/CLAUDE.md', // not an ancestor of a job: ignored
    ];
    expect(await findStrayClaudeMd('/Users/asha/QA-Workbench', mac(files))).toEqual([
      '/Users/asha/QA-Workbench/.jobs/CLAUDE.local.md',
      '/Users/asha/QA-Workbench/CLAUDE.md',
      '/Users/asha/CLAUDE.md',
      '/Users/.claude/CLAUDE.md',
    ]);
  });
  it('works with Windows paths', async () => {
    expect(await findStrayClaudeMd('D:\\QA', win({}, ['D:\\CLAUDE.md']))).toEqual(['D:\\CLAUDE.md']);
  });
});
