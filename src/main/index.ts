// Main process entry (design §3.6 Electron baseline).
import { app, BrowserWindow, Notification, session, utilityProcess } from 'electron';
import path from 'node:path';
import { handleAppProtocol, registerAppScheme } from './appProtocol';
import { ApprovalService } from './core/approvals/approvalService';
import { EditorSaves, ProjectQueue } from './core/approvals/projectQueue';
import { DataFolderService } from './core/dataFolder/dataFolder';
import { DataFolderGate } from './core/dataFolder/dataFolderGate';
import { IndexService, type WorkerPort } from './core/index/indexService';
import { GuardService, type GuardWorkerPort } from './core/guard/guardService';
import { JobRunner } from './core/jobs/jobRunner';
import { NotificationService, notifyJobs, type DesktopSink } from './core/notifications/notificationService';
import { RUNTIME_INSTALL_JOB, runtimeInstallJob } from './core/runtime/installJob';
import { RuntimeManager } from './core/runtime/runtimeManager';
import { JobLogFiles } from './core/jobs/jobLogFile';
import { PidRegistry } from './core/jobs/pidRegistry';
import { killAllTrees } from './core/jobs/processTree';
import { RunSecrets } from './core/jobs/runSecrets';
import { SecretStore } from './core/secrets/secretStore';
import { safeStorageCrypto } from './secretCrypto';
import { pickFile, pickFolder, registerIpc } from './ipc';
import { DocumentIntake } from './core/docs/documentIntake';
import { SheetMapping } from './core/sheets/sheetMapping';
import { ReleaseNotes } from './core/releases/releaseNotes';
import { RELEASE_DELTA_JOB, ReleaseAi, TEST_IMPACT_JOB } from './core/releases/releaseAi';
import { ReleaseReview } from './core/releases/releaseReview';
import { TestCaseStore } from './core/testCases/testCaseStore';
import { CaseImport } from './core/testCases/caseImport';
import { SOURCE_SYNC_JOB, SourceSync } from './core/source/sourceSync';
import { ClaudeStatus } from './core/ai/claudeStatus';
import { AiProfiles, SerialQueue } from './core/ai/aiProfiles';
import { AiStatus } from './core/ai/aiStatus';
import { AiUsageLedger } from './core/ai/aiUsage';
import { AiAnswers } from './core/ai/aiAnswers';
import { createEngineDeps } from './core/ai/engineWiring';
import { ConnectionTest } from './core/ai/connectionTest';
import { JiraSettings } from './core/jira/jiraSettings';
import { AccountRegistry } from './core/accounts/accountRegistry';
import { JobWorkspaces } from './core/ai/jobWorkspace';
import { InvocationFiles, jobEnv } from './core/ai/claudeInvocation';
import { Proposals } from './core/ai/proposals';
import { WorkbenchSettings } from './core/settings/workbenchSettings';
import { FileStore } from './core/fileStore';
import { SchemaVersionGate } from './core/schemaVersionGate';
import { ProjectService } from './core/projects/projectService';
import { diskStatus, formatBytes, REFUSE_RUN_BELOW_BYTES, WARN_BELOW_BYTES } from './core/retention/diskSpace';
import { RetentionService } from './core/retention/retention';
import { RETENTION_JOB, retentionJob } from './core/retention/retentionJob';
import { hardenSession, hardenWebContents, type HardeningEvent } from './security/hardening';
import { APP_ORIGIN, hasDebuggerSwitch } from './security/policy';

// Dev server origin is trusted only in unpackaged development runs (electron-vite sets the variable).
const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined;
const devOrigin = devUrl ? new URL(devUrl).origin : undefined;

// Packaged builds refuse Chromium debugger switches (no fuse covers them).
if (app.isPackaged && hasDebuggerSwitch((name) => app.commandLine.hasSwitch(name))) {
  app.exit(1);
}

registerAppScheme();
// Windows shows toasts only for an app with an AppUserModelID; it must match the installer's (appId).
if (process.platform === 'win32') app.setAppUserModelId('app.qaworkbench.desktop');

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false,
    title: 'QA Workbench',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => (mainWindow = null));
  void mainWindow.loadURL(devUrl ?? `${APP_ORIGIN}/index.html`);
}

/** Each kind of blocked action is logged once per detail, so a hostile page cannot flood the log. */
function logBlockedOnce(): (e: HardeningEvent) => void {
  const seen = new Set<string>();
  return (e) => {
    const key = `${e.kind}:${e.detail}`;
    if (seen.has(key) || seen.size > 200) return;
    seen.add(key);
    console.warn(`blocked ${e.kind}: ${e.detail}`);
  };
}

function showMainWindow(): void {
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Desktop notifications from the main process (no renderer permission involved). Shown notifications
// are kept referenced until clicked or closed, or their click handler can be garbage-collected.
function electronDesktop(): DesktopSink {
  const live = new Set<Notification>();
  return {
    isSupported: () => Notification.isSupported(),
    isAppFocused: () => BrowserWindow.getFocusedWindow() !== null,
    show: (n, onClick) => {
      const note = new Notification({ title: n.title, body: n.body, silent: false });
      live.add(note);
      const drop = () => live.delete(note);
      note.on('click', () => {
        drop();
        onClick();
      });
      note.on('close', drop);
      note.on('failed', drop);
      note.show();
    },
  };
}

// Readable names for job types in notifications; features add theirs as they register jobs.
const JOB_LABELS: Record<string, string> = { [RUNTIME_INSTALL_JOB]: 'Test runtime install', [RETENTION_JOB]: 'Evidence clean-up', [SOURCE_SYNC_JOB]: 'Source pull', [RELEASE_DELTA_JOB]: 'Release changes (AI)', [TEST_IMPACT_JOB]: 'Test impact (AI)' };

function spawnIndexWorker(): WorkerPort {
  const child = utilityProcess.fork(path.join(__dirname, 'indexWorker.js'), [], { serviceName: 'QA Workbench Index' });
  return {
    postMessage: (m) => child.postMessage(m),
    onMessage: (cb) => child.on('message', cb),
    onExit: (cb) => child.on('exit', cb),
    kill: () => void child.kill(),
  };
}

function spawnGuardWorker(): GuardWorkerPort {
  const child = utilityProcess.fork(path.join(__dirname, 'guardWorker.js'), [], { serviceName: 'QA Workbench Production Guard' });
  return {
    postMessage: (m) => child.postMessage(m),
    onMessage: (cb) => child.on('message', cb),
    onExit: (cb) => child.on('exit', cb),
    kill: () => void child.kill(),
  };
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  // Every web contents and every session is locked down as it is created (C-12a, design §3.6).
  const hardening = { devOrigin, onBlocked: logBlockedOnce() };
  app.on('web-contents-created', (_event, contents) => hardenWebContents(contents, hardening));
  app.on('session-created', (ses) => hardenSession(ses, hardening));

  void app.whenReady().then(async () => {
    // Test credentials a crashed run left behind are deleted before anything else starts (C-06d).
    const runSecrets = new RunSecrets(path.join(app.getPath('userData'), 'run-secrets'));
    await runSecrets.sweep().catch((e: unknown) => console.error('run-secrets sweep failed:', (e as Error).message));
    // Per-job Claude settings files of an earlier session (F2-01b); no job runs yet.
    await new InvocationFiles(app.getPath('userData')).sweep().catch((e: unknown) => console.error('claude settings sweep failed:', (e as Error).message));
    hardenSession(session.defaultSession, hardening); // no-op if session-created already did it
    handleAppProtocol(path.join(__dirname, '../renderer'));
    // The data folder must stay outside the app: the install folder when packaged, the repository in development.
    const appDir = app.isPackaged ? path.dirname(app.getAppPath()) : app.getAppPath();
    const dataFolder = new DataFolderService({ platform: process.platform, home: app.getPath('home'), env: process.env, userData: app.getPath('userData'), appDir });
    const index = new IndexService(spawnIndexWorker, { dbPath: path.join(app.getPath('userData'), 'index', 'index.db'), gate: dataFolder.gate });
    let currentRoot: string | null = null;
    const currentStore = () => {
      if (!currentRoot) throw new Error('No data folder is set up.');
      return dataFolder.store(currentRoot);
    };
    // One write queue per project for approvals and editor saves (C-08a); journaled approvals (C-08b).
    const projectQueue = new ProjectQueue();
    const reindex = (project: string) => void index.sync(project).catch(() => undefined);
    const editor = new EditorSaves(projectQueue, currentStore, reindex);
    const approvals = new ApprovalService(projectQueue, currentStore, reindex);
    // Set once jobs and notifications exist (below); called when a data folder opens.
    let afterOpen: (root: string) => void = () => undefined;
    const openIndex = (root: string): void => {
      currentRoot = root;
      afterOpen(root);
      // Approvals a crash interrupted are finished first, so the index never sees half of one.
      void approvals
        .replayAll()
        .then((r) => {
          for (const [p, x] of Object.entries(r)) if (x.broken.length) console.error(`approvals in ${p} could not be finished:`, x.broken);
        })
        .catch((e: unknown) => console.error('approval replay failed:', (e as Error).message))
        .finally(() => void index.open(root).catch((e: unknown) => console.error('index sync failed:', (e as Error).message)));
    };
    const secrets = new SecretStore(path.join(app.getPath('userData'), 'secrets'), safeStorageCrypto);
    // Test runtime (C-10a): pinned Node bundled with the app, pinned packages and browsers under userData.
    const runtime = new RuntimeManager({
      templateDir: app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(app.getAppPath(), 'runtime'),
      nodeDir: app.isPackaged ? path.join(process.resourcesPath, 'node') : path.join(app.getAppPath(), 'vendor', 'node', `${process.platform}-${process.arch}`),
      root: path.join(app.getPath('userData'), 'runtime'),
    });
    void dataFolder.status().then((s) => s.initialized && s.dataRoot && openIndex(s.dataRoot));
    app.on('will-quit', () => index.dispose());

    // Production guard (C-09). The worker starts with the first scope. If it dies, the scope's owner is
    // told and must stop (C-10 stops the run); browsers already fail closed without it (S-06 f).
    // Notification centre (C-11): in-app list plus desktop banners when the window is not focused.
    const notifications = new NotificationService({ desktop: electronDesktop(), onActivate: () => showMainWindow() });
    const guard = new GuardService(spawnGuardWorker, {
      onUnavailable: (scope, reason) => {
        console.error(`production guard lost for ${scope}: ${reason}`);
        notifications.add({ kind: 'problem', title: 'Production guard stopped', body: `The guard for ${scope} stopped (${reason}). Its test traffic is blocked.` });
      },
    });
    app.on('will-quit', () => guard.dispose());

    // Jobs (C-06). Job types are registered by the features that own them.
    // Orphans of a crashed earlier session are killed first (FRS §3.3).
    const pids = new PidRegistry(path.join(app.getPath('userData'), 'jobs', 'pids'));
    void pids.sweep().then(
      (r) => r.killedGroups.length > 0 && console.warn(`killed ${r.killedGroups.length} orphaned process group(s) from an earlier session`),
      () => undefined,
    );
    const jobLogs = new JobLogFiles(path.join(app.getPath('userData'), 'logs', 'jobs'));
    const jobs = new JobRunner({
      isReadOnly: () => dataFolder.gate.readOnly,
      pids,
      logSink: (job, line) => void jobLogs.append(job.type, job.id, line),
    });
    jobs.register(RUNTIME_INSTALL_JOB, runtimeInstallJob(runtime)); // C-10b
    // Retention (C-13): traces and videos of old runs, shortly after the data folder opens.
    const retention = new RetentionService(currentStore);
    const keepRuns = async (): Promise<number> => (await currentStore().readData('workbench', 'workbench.yaml')).preferences.retentionRuns;
    jobs.register(RETENTION_JOB, retentionJob(retention, keepRuns));
    // Source sync (F1-05a): takes the project lock shared with AI jobs.
    const sourceSync = new SourceSync(currentStore, jobs, projectQueue, reindex);
    // AI status (F1-06a): settings of this machine in userData/ai.json.
    const userStore = new FileStore(app.getPath('userData'), { gate: new SchemaVersionGate() });
    // AI profiles (UA-09): the first start of this version creates ai-profiles.json before anything can
    // write ai.json (design §3.9; IPC and registerIpc come later, the window last). One instance and one
    // settings queue for profiles, the usage ledger and the fallback answers. AI jobs take their readiness
    // and profile snapshot from AiStatus (UA-08a); Settings uses the same instances over IPC (UA-10).
    const aiQueue = new SerialQueue();
    const aiProfiles = new AiProfiles(userStore, secrets, aiQueue);
    const migrated = await aiProfiles.ensure().catch((e: unknown) => {
      console.error('AI profiles setup failed:', (e as Error).message);
      return 'exists' as const;
    });
    if (migrated !== 'exists') console.warn(`AI profiles created (${migrated === 'upgrade' ? 'Claude Code kept active' : 'new install, no provider active'})`);
    const claudeStatus = new ClaudeStatus(userStore);
    const aiUsage = new AiUsageLedger(userStore, aiQueue);
    const aiStatus = new AiStatus(aiProfiles, secrets, claudeStatus, aiUsage);
    // API profiles run on the agent engine (UA-08b, design §3.2): provider requests go through an in-memory
    // session of their own, so the OS proxy and certificates apply and no provider cookie is kept anywhere.
    const aiSession = session.fromPartition('qawb-ai');
    const aiFetch = (url: string, init: RequestInit): Promise<Response> => aiSession.fetch(url, init);
    const aiUserAgent = `QA-Workbench/${app.getVersion()}`;
    const aiAnswers = new AiAnswers(userStore, aiQueue);
    const aiEngine = createEngineDeps({
      profiles: aiProfiles,
      secrets,
      usage: aiUsage,
      answers: aiAnswers,
      fetch: aiFetch,
      userAgent: aiUserAgent,
    });
    // Test connection (UA-11): the same session and user agent as AI jobs.
    const aiTest = new ConnectionTest({ profiles: aiProfiles, secrets, usage: aiUsage, claude: claudeStatus, fetch: aiFetch, userAgent: aiUserAgent });
    // Settings (F1-06b): workbench.yaml form; Jira site/email in userData/jira.json, token in SecretStore.
    const workbenchSettings = new WorkbenchSettings(currentStore);
    const jiraSettings = new JiraSettings(userStore, secrets);
    // Test-account registry (F1-07): accounts.yaml on the project queue, passwords in SecretStore.
    const accounts = new AccountRegistry(currentStore, projectQueue, secrets, reindex);
    // AI job workspaces (F2-01a): .jobs/<id>/ with the pre-job source baseline; failed ones kept 7 days.
    const jobWorkspaces = new JobWorkspaces(currentStore, (ctx, slug) => sourceSync.baseline(ctx, slug));
    // AI proposals (F2-02b): proposals/<type>/<id>/, written to a hidden temp folder and renamed.
    const proposals = new Proposals(currentStore);
    jobs.register(SOURCE_SYNC_JOB, sourceSync.job());
    // Release notes (F1-04) and their AI tasks (F2-03a): delta and test impact, ending as proposals.
    const releases = new ReleaseNotes(currentStore, pickFile, projectQueue, reindex);
    const releaseAi = new ReleaseAi(currentStore, releases, jobs, proposals, {
      store: currentStore,
      workspaces: jobWorkspaces,
      proposals,
      baseline: (ctx, slug) => sourceSync.baseline(ctx, slug),
      aiCheck: (refresh) => aiStatus.check(refresh),
      files: new InvocationFiles(app.getPath('userData')),
      platform: process.platform,
      home: app.getPath('home'),
      userData: app.getPath('userData'),
      env: () => jobEnv(process.env, { platform: process.platform }),
      engine: aiEngine,
    });
    releaseAi.register();
    // Release proposal review (F2-03b): journaled approvals; the approver is the QA identity in Settings;
    // the fallback warning comes from ai-answers.json (UA-12).
    const releaseReview = new ReleaseReview(
      currentStore,
      approvals,
      () =>
        workbenchSettings.get().then(
          (w) => w.form.qaIdentity.name,
          () => null,
        ),
      { answers: aiAnswers },
    );
    notifyJobs(jobs, notifications, { label: (t) => JOB_LABELS[t] ?? t, quietOnSuccess: new Set([RETENTION_JOB]) });
    let retentionTimer: ReturnType<typeof setTimeout> | undefined;
    afterOpen = (root) => {
      clearTimeout(retentionTimer);
      // Workspaces of jobs that ended more than 7 days ago; jobs still known to this session are kept.
      if (!dataFolder.gate.readOnly) {
        const active = new Set(jobs.list().filter((j) => !['succeeded', 'failed', 'cancelled'].includes(j.status)).map((j) => j.id));
        void jobWorkspaces.sweep(active).then(
          (ids) => ids.length > 0 && console.warn(`removed ${ids.length} old AI job workspace(s)`),
          (e: unknown) => console.error('job workspace sweep failed:', (e as Error).message),
        );
        // Temp proposal folders left by a crash; only when no job could be writing one.
        if (active.size === 0) {
          void proposals.sweepTemp().then(
            (dirs) => dirs.length > 0 && console.warn(`removed ${dirs.length} unfinished proposal folder(s)`),
            (e: unknown) => console.error('proposal sweep failed:', (e as Error).message),
          );
        }
      }
      retentionTimer = setTimeout(() => {
        if (!dataFolder.gate.readOnly) void Promise.resolve().then(() => jobs.submit(RETENTION_JOB, null, {})).catch(() => undefined);
      }, 30_000);
      // Low disk: told once per data folder open; the banner (disk.status) keeps showing it.
      void diskStatus(root).then((d) => {
        if (d.level === 'ok' || d.free === null) return;
        notifications.add({
          kind: 'problem',
          key: 'disk-space',
          title: d.level === 'critical' ? 'Disk almost full: runs are blocked' : 'Disk space is low',
          body: `${formatBytes(d.free)} free on the data folder's disk. Runs need at least ${formatBytes(REFUSE_RUN_BELOW_BYTES)}; below ${formatBytes(WARN_BELOW_BYTES)} you get this warning.`,
          desktopBody: `${formatBytes(d.free)} free on the data folder's disk.`,
        });
      });
    };
    if (currentRoot) afterOpen(currentRoot);
    app.on('will-quit', () => clearTimeout(retentionTimer));
    const sheets = new SheetMapping(currentStore, projectQueue, reindex);
    const testCases = new TestCaseStore(currentStore, projectQueue, approvals, reindex);
    registerIpc(devOrigin, {
      dataFolder: new DataFolderGate(dataFolder, pickFolder, openIndex), index, secrets, projectQueue, editor, approvals, runtime,
      startRuntimeInstall: () => jobs.submit(RUNTIME_INSTALL_JOB, null, {}),
      notifications,
      docs: new DocumentIntake(currentStore, pickFile, projectQueue, reindex),
      sheets,
      releases,
      releaseAi,
      releaseReview,
      testCases,
      caseImport: new CaseImport(currentStore, sheets, testCases),
      source: sourceSync,
      ai: { profiles: aiProfiles, status: aiStatus, claudeCode: claudeStatus, test: aiTest },
      workbench: workbenchSettings,
      jira: jiraSettings,
      accounts,
      diskStatus: () => (currentRoot ? diskStatus(currentRoot) : Promise.resolve({ free: null, level: 'ok' as const })),
      projects: new ProjectService(currentStore, projectQueue, { get: () => dataFolder.selectedProject(), set: (s) => dataFolder.setSelectedProject(s) }, reindex),
    });
    let quitting = false;
    app.on('before-quit', (e) => {
      const busy = jobs.list().some((j) => j.status === 'queued' || j.status === 'running' || j.status === 'waiting-for-user');
      if (quitting || !busy) return;
      // Stop every job before quitting; a job that ignores the stop signal cannot hold the app open.
      e.preventDefault();
      quitting = true;
      // Then SIGKILL whatever is left, so no job process (or detached browser) outlives the app.
      void Promise.race([jobs.shutdown(), new Promise((r) => setTimeout(r, 10_000))])
        .then(() => killAllTrees())
        .finally(() => app.quit());
    });
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
