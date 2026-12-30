// Typed IPC registration (design §3.6/§3.7): sender-frame origin check, then zod validation.
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import Database from 'better-sqlite3';
import type { Channel } from '../shared/channels';
import { ipcSchemas, type IpcRequest, type IpcResponse } from '../shared/ipc';
import type { ApprovalService } from './core/approvals/approvalService';
import { ConflictError, type EditorSaves, type ProjectQueue } from './core/approvals/projectQueue';
import type { DataFolderGate } from './core/dataFolder/dataFolderGate';
import { IntakeError, type DocumentIntake } from './core/docs/documentIntake';
import { SourceError, type SourceSync } from './core/source/sourceSync';
import type { ClaudeStatus } from './core/ai/claudeStatus';
import { PROFILE_PRESETS, type AiProfiles } from './core/ai/aiProfiles';
import { UNTESTED_KINDS, type AiStatus } from './core/ai/aiStatus';
import type { ConnectionTest } from './core/ai/connectionTest';
import { changeDto, claudeCodeDto, presetsDto, profilesDto, statusDto, testDto } from './aiIpc';
import type { AccountRegistry } from './core/accounts/accountRegistry';
import type { JiraSettings } from './core/jira/jiraSettings';
import type { WorkbenchSettings } from './core/settings/workbenchSettings';
import { SCHEMA_VERSION } from './core/schemas';
import { SecretUnavailableError } from './core/secrets/secretStore';
import { LINKS, OPEN_FAILED_TEXT } from '../shared/links';
import { ReleaseError, type ReleaseNotes } from './core/releases/releaseNotes';
import { ReleaseAiError, type ReleaseAi } from './core/releases/releaseAi';
import { ReviewError, type ReleaseReview } from './core/releases/releaseReview';
import { CaseError, type NewCase, type TestCaseStore } from './core/testCases/testCaseStore';
import { ImportError, type CaseImport } from './core/testCases/caseImport';
import { MappingError, type SheetMapping } from './core/sheets/sheetMapping';
import { JobError } from './core/jobs/jobRunner';
import type { DiskStatus } from './core/retention/diskSpace';
import type { ProjectService } from './core/projects/projectService';
import type { IndexService } from './core/index/indexService';
import type { NotificationService } from './core/notifications/notificationService';
import type { RuntimeManager } from './core/runtime/runtimeManager';
import type { SecretStore } from './core/secrets/secretStore';
import { isTrustedSender } from './security/policy';

type Handler<C extends Channel> = (req: IpcRequest<C>, event: IpcMainInvokeEvent) => Promise<IpcResponse<C>> | IpcResponse<C>;

export function handle<C extends Channel>(channel: C, devOrigin: string | undefined, fn: Handler<C>): void {
  ipcMain.handle(channel, async (event, payload: unknown) => {
    if (!isTrustedSender(event.senderFrame, devOrigin)) throw new Error(`IPC ${channel}: untrusted sender`);
    const req = ipcSchemas[channel].request.parse(payload ?? {}) as IpcRequest<C>;
    return fn(req, event);
  });
}

export interface Services {
  dataFolder: DataFolderGate;
  index: IndexService;
  /** No channel returns a secret value; feature tasks add write-only and status channels. */
  secrets: SecretStore;
  /** Approvals (C-08) and editor saves share this per-project queue. */
  projectQueue: ProjectQueue;
  editor: EditorSaves;
  approvals: ApprovalService;
  runtime: RuntimeManager;
  /** Submits the runtime.install job (C-10b); returns its job id. */
  startRuntimeInstall: () => string;
  notifications: NotificationService;
  docs: DocumentIntake;
  sheets: SheetMapping;
  releases: ReleaseNotes;
  /** Release delta and test-impact AI jobs (F2-03a). */
  releaseAi: ReleaseAi;
  /** Approve or reject release proposals (F2-03b). */
  releaseReview: ReleaseReview;
  /** Test cases and their lifecycle (F2-04a). */
  testCases: TestCaseStore;
  /** Import of mapped test-case sheets (F2-05a). */
  caseImport: CaseImport;
  source: SourceSync;
  /** Settings form for workbench.yaml (F1-06b). */
  workbench: WorkbenchSettings;
  /** Jira site, email and token of this machine (F1-06b). */
  jira: JiraSettings;
  /** Test-account registry (F1-07). */
  accounts: AccountRegistry;
  /**
   * AI settings of this machine (Universal AI §3.8): profiles (keys write-only), the status of the active
   * profile, and the Claude Code card (F1-06a). The same instances serve AI jobs.
   */
  ai: {
    profiles: Pick<AiProfiles, 'list' | 'save' | 'setKey' | 'clearKey' | 'remove' | 'activate' | 'acceptPrivacy' | 'reset'>;
    status: Pick<AiStatus, 'status'>;
    claudeCode: Pick<ClaudeStatus, 'status' | 'setBinary' | 'setPersonalAccepted'>;
    /** Test connection (UA-11): sends through the same session as AI jobs; the key never leaves main. */
    test: Pick<ConnectionTest, 'run'>;
  };
  /** Free space on the data folder's disk (C-13). */
  diskStatus: () => Promise<DiskStatus>;
  projects: ProjectService;
}

export function registerIpc(devOrigin: string | undefined, services: Services): void {
  handle('app.info', devOrigin, () => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron ?? 'unknown',
    packaged: app.isPackaged,
    sqlite: sqliteVersion(),
    dataFormat: SCHEMA_VERSION,
  }));
  handle('dataFolder.status', devOrigin, () => services.dataFolder.status());
  handle('dataFolder.choose', devOrigin, () => services.dataFolder.choose());
  handle('dataFolder.initialize', devOrigin, (req) => services.dataFolder.initialize(req.dataRoot, req.qaIdentity));
  handle('runtime.status', devOrigin, () => services.runtime.status());
  handle('runtime.install', devOrigin, () => ({ jobId: services.startRuntimeInstall() }));
  // The file comes from the system dialog in the main process; the request names no path (C-12c).
  handle('docs.pickAndUpload', devOrigin, async (req) => {
    try {
      return await services.docs.pickAndUpload(req);
    } catch (e) {
      if (e instanceof IntakeError) return { cancelled: false as const, error: e.message };
      throw e;
    }
  });
  handle('docs.list', devOrigin, (req) => services.docs.list(req.slug));
  handle('docs.setCurrent', devOrigin, async (req) => {
    try {
      return { ok: true as const, ...(await services.docs.setCurrent(req.slug, req.docType, req.id)) };
    } catch (e) {
      if (e instanceof IntakeError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  // Sheet column mapping (F1-03): the sheet is found through its manifest entry, never a renderer path.
  handle('sheets.inspect', devOrigin, async (req) => {
    try {
      return { ok: true as const, ...(await services.sheets.inspect(req.slug, req.docType, req.id)) };
    } catch (e) {
      if (e instanceof MappingError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  handle('sheets.saveMapping', devOrigin, async (req) => {
    try {
      return { ok: true as const, ...(await services.sheets.save(req.slug, req.docType, req.id, req.tab, req.headerRow, req.columns)) };
    } catch (e) {
      if (e instanceof MappingError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  // Release notes (F1-04): the note file comes from the system dialog; the request names no path.
  handle('releases.list', devOrigin, (req) => services.releases.list(req.slug));
  handle('releases.pickAndAdd', devOrigin, async (req) => {
    try {
      return await services.releases.pickAndAdd(req);
    } catch (e) {
      if (e instanceof ReleaseError) return { cancelled: false as const, error: e.message };
      throw e;
    }
  });
  handle('releases.setStatus', devOrigin, async (req) => {
    try {
      return { ok: true as const, ...(await services.releases.setStatus(req)) };
    } catch (e) {
      if (e instanceof ReleaseError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  // Release AI (F2-03a): the renderer names a release and a kind; inputs and prompts are built in main.
  handle('releases.ai.status', devOrigin, (req) => services.releaseAi.status(req.slug));
  handle('releases.ai.start', devOrigin, async (req) => {
    try {
      return { ok: true as const, jobId: await services.releaseAi.start(req.slug, req.id, req.kind) };
    } catch (e) {
      if (e instanceof ReleaseAiError || e instanceof ReleaseError || e instanceof JobError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  handle('releases.ai.cancel', devOrigin, (req) => ({ ok: services.releaseAi.cancel(req.slug, req.jobId) }));
  handle('releases.ai.retry', devOrigin, (req) => {
    try {
      const jobId = services.releaseAi.retry(req.slug, req.jobId);
      return jobId ? { ok: true as const, jobId } : { ok: false as const, error: 'This job is not waiting for a retry.' };
    } catch (e) {
      if (e instanceof JobError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  // Release proposal review (F2-03b): the file to place is read in main from the proposal folder, never sent by the renderer.
  handle('releases.review.view', devOrigin, async (req) => {
    try {
      return { ok: true as const, ...(await services.releaseReview.view(req.slug, req.kind, req.proposalId)) };
    } catch (e) {
      if (e instanceof ReviewError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  // Test cases (F2-04a): the approver is the QA identity in Settings, never sent by the renderer.
  handle('testCases.list', devOrigin, (req) => services.testCases.list(req.slug));
  const qaName = () => services.workbench.get().then((w) => w.form.qaIdentity.name, () => '');
  handle('testCases.get', devOrigin, async (req) => {
    try {
      const { testCase: t, hash } = await services.testCases.get(req.slug, req.id);
      return {
        ok: true as const,
        id: t.id,
        status: t.status,
        fields: {
          title: t.title,
          module: t.module,
          platforms: t.platforms,
          ...(t.role !== undefined ? { role: t.role } : {}),
          preconditions: t.preconditions ?? [],
          testData: t.testData ?? [],
          steps: t.steps,
          priority: t.priority,
          tags: t.tags ?? [],
          requirementRefs: t.requirementRefs ?? [],
          releaseRefs: t.releaseRefs ?? [],
          bugRefs: t.bugRefs ?? [],
          needsHuman: t.needsHuman ?? false,
        },
        scriptRefs: t.scriptRefs ?? [],
        history: t.history ?? [],
        hash,
      };
    } catch (e) {
      if (e instanceof CaseError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  handle('testCases.create', devOrigin, async (req) => {
    const by = (await qaName()).trim();
    if (!by) return { ok: false as const, error: 'Set your name in Settings (QA identity) first.' };
    try {
      return { ok: true as const, ...(await services.testCases.create(req.slug, req.fields as NewCase, by)) };
    } catch (e) {
      if (e instanceof CaseError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  handle('testCases.update', devOrigin, async (req) => {
    const r = await services.testCases.update(req.slug, { id: req.id, expectedHash: req.expectedHash, fields: req.fields as NewCase, by: await qaName() });
    if (r.ok) return r;
    return { ok: false as const, conflict: r.conflict, error: r.conflict ? 'This test case was changed since you opened it. Reload it to see the current version; your edits are not saved.' : r.error };
  });
  handle('testCases.bulk', devOrigin, async (req) => {
    try {
      const r = await services.testCases.bulk(req.slug, { to: req.to, items: req.items, by: await qaName(), ...(req.note !== undefined ? { note: req.note } : {}) });
      return {
        ok: true as const,
        results: r.map(({ id, result: x }) => ({ id, ok: x.ok, conflict: !x.ok && x.conflict, error: x.ok ? null : x.conflict ? 'changed since the list was loaded' : x.error })),
      };
    } catch (e) {
      if (e instanceof CaseError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  // Sheet import (F2-05a): the sheet is named by its manifest id; the importer is the QA identity in main.
  handle('testCases.importPreview', devOrigin, async (req) => {
    const { slug, ...r } = req;
    try {
      return { ok: true as const, ...(await services.caseImport.preview(slug, r)) };
    } catch (e) {
      if (e instanceof ImportError || e instanceof CaseError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  handle('testCases.importApply', devOrigin, async (req) => {
    const { slug, ...r } = req;
    try {
      const results = await services.caseImport.apply(slug, { ...r, by: await qaName() });
      return { ok: true as const, results: results.map((x) => (x.ok ? { ...x, conflict: false, error: null } : { ...x, action: null })) };
    } catch (e) {
      if (e instanceof ImportError || e instanceof CaseError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  handle('testCases.transition', devOrigin, async (req) => {
    const by = await qaName();
    const r = await services.testCases.transition(req.slug, { id: req.id, to: req.to, expectedHash: req.expectedHash, by, ...(req.note !== undefined ? { note: req.note } : {}) });
    if (r.ok) return r;
    return { ok: false as const, conflict: r.conflict, error: r.conflict ? 'This test case changed since the list was loaded. Refresh and try again.' : r.error };
  });
  handle('releases.review.decide', devOrigin, async (req) => {
    const r = await services.releaseReview.decide(req.slug, { kind: req.kind, proposalId: req.proposalId, contentHash: req.contentHash, decision: req.decision, ...(req.note !== undefined ? { note: req.note } : {}) });
    if (r.ok) return { ok: true as const };
    return { ok: false as const, conflict: r.conflict, error: r.conflict ? 'This proposal changed since you opened it. Reload to see the current version.' : r.error };
  });
  // Source sync (F1-05a): runs as a job under the project lock; the renderer names no path or URL.
  handle('source.status', devOrigin, async (req) => {
    const st = await services.source.status(req.slug);
    return { ...st, lastSync: st.lastSync ? { ...st.lastSync, changes: st.lastSync.changes.slice(0, 300) } : null };
  });
  handle('source.pull', devOrigin, async (req) => {
    try {
      return { ok: true as const, jobId: await services.source.start(req.slug, req.reclone) };
    } catch (e) {
      if (e instanceof SourceError || e instanceof JobError) return { ok: false as const, error: e.message };
      throw e;
    }
  });
  handle('source.excludes', devOrigin, () => services.source.excludes());
  handle('source.saveExcludes', devOrigin, async (req) => {
    try {
      const r = await services.source.saveExcludes(req.patterns, req.expectedHash);
      return r.ok ? r : { ok: false as const, conflict: false, errors: r.errors };
    } catch (e) {
      if (e instanceof ConflictError) return { ok: false as const, conflict: true, errors: [e.message] };
      throw e;
    }
  });
  // Settings (F1-06b).
  handle('settings.get', devOrigin, () => services.workbench.get());
  handle('settings.save', devOrigin, (req) => services.workbench.save(req.form, req.expectedHash));
  handle('jira.get', devOrigin, () => services.jira.get());
  handle('jira.save', devOrigin, async (req) => {
    try {
      return await services.jira.save(req);
    } catch (e) {
      if (e instanceof SecretUnavailableError) return { ok: false as const, errors: [e.message] };
      throw e;
    }
  });
  handle('jira.clear', devOrigin, () => services.jira.clear());
  handle('accounts.list', devOrigin, (req) => services.accounts.list(req.slug));
  handle('accounts.add', devOrigin, (req) => services.accounts.add(req.slug, req.expectedHash, req.account));
  handle('accounts.edit', devOrigin, (req) => services.accounts.edit(req.slug, req.expectedHash, req.alias, { email: req.email, purpose: req.purpose }));
  handle('accounts.setPassword', devOrigin, (req) => services.accounts.setPassword(req.slug, req.expectedHash, req.alias, req.password));
  handle('accounts.retire', devOrigin, (req) => services.accounts.retire(req.slug, req.expectedHash, req.alias));
  handle('jira.test', devOrigin, () => services.jira.test());
  // About tab: a fixed address from links.ts, never one from the renderer. The OS error text is not shown.
  handle('app.openLink', devOrigin, async ({ target }) => {
    if (!Object.hasOwn(LINKS, target)) return { ok: false as const, error: OPEN_FAILED_TEXT }; // the schema's enum already refuses it
    try {
      await shell.openExternal(LINKS[target].url);
      return { ok: true as const };
    } catch {
      return { ok: false as const, error: OPEN_FAILED_TEXT };
    }
  });
  // AI (UA-10, Universal AI §3.8): every response is built field by field in aiIpc.ts and never holds a key.
  handle('ai.status', devOrigin, async (req) => statusDto(await services.ai.status.status(req.refresh)));
  handle('ai.claudeCode.status', devOrigin, async (req) => claudeCodeDto(await services.ai.claudeCode.status(req.refresh)));
  handle('ai.chooseBinary', devOrigin, async (req) => {
    let file: string | null = null;
    if (!req.auto) {
      file = await pickProgram();
      if (!file) return { ok: false as const, cancelled: true, error: null };
    }
    try {
      return { ok: true as const, status: claudeCodeDto(await services.ai.claudeCode.setBinary(file)) };
    } catch (e) {
      return { ok: false as const, cancelled: false, error: (e as Error).message };
    }
  });
  handle('ai.setPersonalInstructions', devOrigin, async (req) => claudeCodeDto(await services.ai.claudeCode.setPersonalAccepted(req.accepted)));
  handle('ai.profiles.list', devOrigin, async () => profilesDto(await services.ai.profiles.list()));
  handle('ai.profiles.presets', devOrigin, async () => presetsDto(PROFILE_PRESETS, UNTESTED_KINDS));
  handle('ai.profiles.save', devOrigin, async (req) => changeDto(await services.ai.profiles.save(req)));
  handle('ai.profiles.setKey', devOrigin, async (req) => {
    try {
      return changeDto(await services.ai.profiles.setKey(req.id, req.key));
    } catch (e) {
      if (e instanceof SecretUnavailableError) return { ok: false as const, errors: [e.message] };
      throw e;
    }
  });
  handle('ai.profiles.clearKey', devOrigin, async (req) => changeDto(await services.ai.profiles.clearKey(req.id)));
  handle('ai.profiles.remove', devOrigin, async (req) => changeDto(await services.ai.profiles.remove(req.id)));
  handle('ai.profiles.activate', devOrigin, async (req) => changeDto(await services.ai.profiles.activate(req.id)));
  handle('ai.profiles.acceptPrivacy', devOrigin, async (req) => changeDto(await services.ai.profiles.acceptPrivacy(req.id, req.origin)));
  handle('ai.profiles.reset', devOrigin, async () => profilesDto(await services.ai.profiles.reset()));
  handle('ai.profiles.test', devOrigin, async (req) => testDto(await services.ai.test.run(req.id)));
  handle('disk.status', devOrigin, () => services.diskStatus());
  // Projects (F1-01a): app.yaml is validated in ProjectService; the renderer never names a path.
  handle('project.list', devOrigin, () => services.projects.list());
  handle('project.get', devOrigin, (req) => services.projects.get(req.slug));
  handle('project.save', devOrigin, (req) => (req.mode === 'create' ? services.projects.create(req.app) : services.projects.update(req.slug, req.app, req.expectedHash)));
  handle('project.validate', devOrigin, (req) => services.projects.validate(req.slug, req.app, req.reach));
  handle('project.setArchived', devOrigin, async (req) => {
    await services.projects.setArchived(req.slug, req.archived);
    return { ok: true as const };
  });
  handle('project.select', devOrigin, async (req) => {
    await services.projects.select(req.slug);
    return { ok: true as const };
  });
  handle('notifications.list', devOrigin, () => ({ unread: services.notifications.unread(), items: services.notifications.list() }));
  handle('notifications.markRead', devOrigin, (req) => ({ unread: services.notifications.markRead(req.ids) }));
  handle('index.status', devOrigin, async () => {
    const s = services.index.status;
    const stats = s.state === 'not-open' ? null : await services.index.request({ op: 'stats' }).catch(() => null);
    const l = s.lastSync;
    return { state: s.state, error: s.error, stats, lastSync: l && { scanned: l.scanned, added: l.added, updated: l.updated, removed: l.removed, rebuilt: l.rebuilt, ms: l.ms } };
  });
}

/** System file picker for one file of the given types, attached to the window that asked. */
export async function pickFile(o: { title: string; extensions: readonly string[] }): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow();
  const opts: Electron.OpenDialogOptions = { title: o.title, buttonLabel: 'Upload', properties: ['openFile'], filters: [{ name: 'Documents', extensions: [...o.extensions] }] };
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || r.filePaths.length === 0 ? null : (r.filePaths[0] ?? null);
}

/** System picker for the claude program (no extension on macOS; claude.exe on Windows). */
export async function pickProgram(): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow();
  const opts: Electron.OpenDialogOptions = {
    title: 'Choose the Claude Code program (claude)',
    buttonLabel: 'Use this program',
    properties: ['openFile', 'showHiddenFiles'],
    ...(process.platform === 'win32' ? { filters: [{ name: 'Programs', extensions: ['exe'] }] } : {}),
  };
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || r.filePaths.length === 0 ? null : (r.filePaths[0] ?? null);
}

/** System folder picker, attached to the window that asked. */
export async function pickFolder(defaultPath: string): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow();
  const opts: Electron.OpenDialogOptions = {
    title: 'Choose the QA Workbench data folder',
    defaultPath,
    buttonLabel: 'Use this folder',
    properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
  };
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || r.filePaths.length === 0 ? null : (r.filePaths[0] ?? null);
}

// P-04 proof that the native module loads in packaged builds. IndexService (C-05) replaces this.
function sqliteVersion(): string {
  const db = new Database(':memory:');
  try {
    return (db.prepare('select sqlite_version() as v').get() as { v: string }).v;
  } finally {
    db.close();
  }
}
