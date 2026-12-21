// DataFolderService (C-03, FRS §3.2): where the data folder is, first-time setup, and startup warnings.
// The location lives in app-private userData/config.json; everything else lives in the data folder.
import * as fs from 'node:fs/promises';
import { DataFileError, FileStore } from '../fileStore';
import type { DataOf } from '../schemas';
import { findStrayClaudeMd } from './claudeMd';
import { detectSyncedFolder, isUnder, pathFor, type PlatformEnv, type SyncProvider } from './syncedFolder';

export const DATA_SUBFOLDERS = ['apps', 'runs', '.jobs', 'backups'] as const;
const IGNORABLE = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized']);
const CONFIG_FILE = 'config.json';
const WORKBENCH_FILE = 'workbench.yaml';

export type DataFolderWarning = { kind: 'synced-folder'; provider: SyncProvider } | { kind: 'claude-md'; path: string };

export interface DataFolderStatus {
  defaultDataRoot: string;
  /** Null until a data folder has been set up. */
  dataRoot: string | null;
  initialized: boolean;
  qaIdentity: { name: string; code: string } | null;
  /** Set when a configured data folder cannot be used (missing, unreadable, invalid workbench.yaml). */
  error: string | null;
  warnings: DataFolderWarning[];
}

export type CandidateCheck = { ok: true; state: 'missing' | 'empty' | 'existing' } | { ok: false; reason: string };

export interface DataFolderOptions extends Omit<PlatformEnv, 'exists'> {
  userData: string;
  /** App install folder (packaged) or repository (development); the data folder must be outside it (BR-15). */
  appDir: string;
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);
const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code;

export class DataFolderService {
  private readonly p;
  private readonly userStore: FileStore;
  private readonly env: PlatformEnv;

  constructor(private readonly o: DataFolderOptions) {
    this.p = pathFor(o.platform);
    this.userStore = new FileStore(o.userData);
    this.env = { platform: o.platform, home: o.home, env: o.env, exists };
  }

  get defaultDataRoot(): string {
    return this.p.join(this.o.home, 'QA-Workbench');
  }

  async configuredRoot(): Promise<string | null> {
    try {
      return (await this.userStore.readData('appConfig', CONFIG_FILE)).dataRoot;
    } catch (e) {
      if (errCode(e) === 'ENOENT') return null;
      throw e;
    }
  }

  /** Is this folder acceptable as a data folder? Does not create anything. */
  async checkCandidate(dataRoot: string): Promise<CandidateCheck> {
    const p = this.p;
    if (!p.isAbsolute(dataRoot)) return { ok: false, reason: 'The folder path must be absolute.' };
    const target = p.resolve(dataRoot);
    if (p.dirname(target) === target) return { ok: false, reason: 'The root of a drive cannot be the data folder.' };
    const real = await this.realOfNearestExisting(target);
    const pl = this.o.platform;
    const home = await this.realOfNearestExisting(this.o.home);
    if (isUnder(home, real, pl)) {
      return { ok: false, reason: isUnder(real, home, pl) ? 'Your home folder itself cannot be the data folder; choose a folder inside it.' : 'The data folder cannot contain your home folder.' };
    }
    for (const [other, label] of [[this.o.userData, "the app's private folder"], [this.o.appDir, 'the app folder']] as const) {
      const realOther = await this.realOfNearestExisting(other);
      if (isUnder(real, realOther, pl) || isUnder(realOther, real, pl)) return { ok: false, reason: `The data folder cannot be inside or contain ${label}.` };
    }
    let entries: string[];
    try {
      const st = await fs.stat(target);
      if (!st.isDirectory()) return { ok: false, reason: 'A file with this name already exists.' };
      entries = await fs.readdir(target);
    } catch (e) {
      if (errCode(e) === 'ENOENT') return { ok: true, state: 'missing' };
      return { ok: false, reason: `The folder cannot be read (${errCode(e) ?? 'error'}).` };
    }
    if (entries.includes(WORKBENCH_FILE)) return { ok: true, state: 'existing' };
    if (entries.every((n) => IGNORABLE.has(n))) return { ok: true, state: 'empty' };
    return { ok: false, reason: 'The folder is not empty and is not a QA Workbench data folder. Choose an empty folder or an existing data folder.' };
  }

  /**
   * Sets up (or adopts) a data folder and remembers it. A new folder needs the QA identity; an existing
   * data folder keeps its own workbench.yaml.
   */
  async initialize(dataRoot: string, qaIdentity?: { name: string; code: string }): Promise<DataFolderStatus> {
    const check = await this.checkCandidate(dataRoot);
    if (!check.ok) throw new Error(check.reason);
    const root = this.p.resolve(dataRoot);
    const store = new FileStore(root);
    if (check.state === 'existing') {
      await store.readData('workbench', WORKBENCH_FILE); // must be valid before adopting it
    } else {
      if (!qaIdentity) throw new Error('Your name and short code are needed to set up a new data folder.');
      await fs.mkdir(root, { recursive: true });
      await store.writeData('workbench', WORKBENCH_FILE, { schemaVersion: 1, qaIdentity });
    }
    for (const sub of DATA_SUBFOLDERS) await fs.mkdir(this.p.join(root, sub), { recursive: true });
    await this.userStore.writeData('appConfig', CONFIG_FILE, { schemaVersion: 1, dataRoot: root });
    return this.status();
  }

  async status(): Promise<DataFolderStatus> {
    const base: DataFolderStatus = { defaultDataRoot: this.defaultDataRoot, dataRoot: null, initialized: false, qaIdentity: null, error: null, warnings: [] };
    let root: string | null;
    try {
      root = await this.configuredRoot();
    } catch (e) {
      return { ...base, error: `App settings are damaged: ${(e as Error).message}` };
    }
    if (!root) return base;
    base.dataRoot = root;
    let wb: DataOf<'workbench'>;
    try {
      wb = await new FileStore(root).readData('workbench', WORKBENCH_FILE);
    } catch (e) {
      const msg = errCode(e) === 'ENOENT' ? `The data folder is missing or not set up: ${root}` : e instanceof DataFileError ? `workbench.yaml is invalid: ${e.message}` : `The data folder cannot be read: ${(e as Error).message}`;
      return { ...base, error: msg };
    }
    return { ...base, initialized: true, qaIdentity: wb.qaIdentity, warnings: await this.warnings(root) };
  }

  async warnings(root: string): Promise<DataFolderWarning[]> {
    const out: DataFolderWarning[] = [];
    const provider = await detectSyncedFolder(await this.realOfNearestExisting(root), this.env);
    if (provider) out.push({ kind: 'synced-folder', provider });
    for (const path of await findStrayClaudeMd(root, this.env)) out.push({ kind: 'claude-md', path });
    return out;
  }

  /** realpath of the path, or of its nearest existing ancestor with the rest appended. */
  private async realOfNearestExisting(target: string): Promise<string> {
    const p = this.p;
    let rest = '';
    for (let d = p.resolve(target); ; d = p.dirname(d)) {
      try {
        const real = await fs.realpath(d);
        return rest ? p.join(real, rest) : real;
      } catch {
        if (p.dirname(d) === d) return p.resolve(target);
        rest = rest ? p.join(p.basename(d), rest) : p.basename(d);
      }
    }
  }
}
