// Renderer-facing wrapper over DataFolderService (C-03). The renderer never names an arbitrary path:
// initialize accepts only the default data folder or a folder the user picked in the system dialog.
import type { CandidateCheck, DataFolderService, DataFolderStatus } from './dataFolder';

export type InitializeResult = { ok: true; status: DataFolderStatus } | { ok: false; reason: string };
export type ChooseResult = { canceled: true } | { canceled: false; path: string; check: CandidateCheck };

export class DataFolderGate {
  private readonly chosen = new Set<string>();

  constructor(
    private readonly service: DataFolderService,
    /** Shows the system folder picker; resolves to the picked path or null. */
    private readonly pickFolder: (defaultPath: string) => Promise<string | null>,
    /** Called after a data folder is set up or adopted (C-05 opens the index on it). */
    private readonly onInitialized: (dataRoot: string) => void = () => undefined,
  ) {}

  status(): Promise<DataFolderStatus> {
    return this.service.status();
  }

  async choose(): Promise<ChooseResult> {
    const picked = await this.pickFolder(this.service.defaultDataRoot);
    if (!picked) return { canceled: true };
    this.chosen.add(picked);
    return { canceled: false, path: picked, check: await this.service.checkCandidate(picked) };
  }

  async initialize(dataRoot: string, qaIdentity?: { name: string; code: string }): Promise<InitializeResult> {
    if (dataRoot !== this.service.defaultDataRoot && !this.chosen.has(dataRoot)) {
      return { ok: false, reason: 'Choose the folder with the Choose… button first.' };
    }
    try {
      const status = await this.service.initialize(dataRoot, qaIdentity);
      if (status.dataRoot) this.onInitialized(status.dataRoot);
      return { ok: true, status };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }
}
