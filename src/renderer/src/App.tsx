import { ThemeToggle } from './ThemeToggle';
import { useEffect, useState } from 'react';
import { AsciiField } from './AsciiField';
import { invoke } from './api';
import { NotificationBell } from './NotificationBell';
import { DiskBanner } from './DiskBanner';
import { ProjectSelector, ProjectsPage, type ProjectList } from './Projects';
import { DataFolderSetup, DataFolderWarnings, ReadOnlyBanner } from './DataFolderSetup';
import { SettingsPage } from './Settings';
import { TestCasesPanel } from './TestCases';
import type { DataFolderStatusDto, IpcResponse } from '../../shared/ipc';

// Tabs from design §1. Each becomes a feature module in later tasks.
export const TABS = ['Config', 'Knowledge', 'Test Design', 'Automation', 'Run', 'Results', 'Dashboard', 'Explore', 'Settings'] as const;
type Tab = (typeof TABS)[number];

export function App() {
  const [tab, setTab] = useState<Tab>('Config');
  const [folder, setFolder] = useState<DataFolderStatusDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [index, setIndex] = useState<IpcResponse<'index.status'> | null>(null);
  const [projects, setProjects] = useState<ProjectList | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    invoke('dataFolder.status', {}).then(setFolder, (e: unknown) => setError(String(e)));
  }, []);

  // Index (C-05): poll while it is building; when it finishes, refresh the folder status, since the
  // sync may have found files from a newer app (read-only, C-04).
  const ready = folder?.initialized === true;
  useEffect(() => {
    if (!ready) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const s = await invoke('index.status', {});
        if (stop) return;
        setIndex(s);
        if (s.state === 'ready' || s.state === 'error') {
          setFolder(await invoke('dataFolder.status', {}));
          return;
        }
      } catch (e) {
        if (!stop) setError(String(e));
        return;
      }
      timer = setTimeout(() => void tick(), 1000);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [ready]);

  // Projects (F1-01a): loaded once the data folder is ready; the selection lives in the main process.
  useEffect(() => {
    if (ready) invoke('project.list', {}).then(setProjects, (e: unknown) => setError(String(e)));
  }, [ready]);
  const refreshProjects = async (select?: string | null) => {
    if (select !== undefined) await invoke('project.select', { slug: select });
    setProjects(await invoke('project.list', {}));
  };
  const selectProject = (slug: string | null) => void refreshProjects(slug).catch((e: unknown) => setError(String(e)));
  const startAdd = () => {
    setTab('Config');
    setAdding(true);
  };

  // No status footer (user request): only problems are shown, as an alert.
  const problem = error ? `Something went wrong talking to the app: ${error}` : index?.state === 'error' ? `Index error: ${index.error ?? 'unknown'}` : null;
  const alert = problem && (
    <div className="readonly app-alert" role="alert" data-testid="app-alert">
      {problem}
    </div>
  );

  if (!folder || !folder.initialized) {
    return (
      <div className="shell setup-shell">
        <AsciiField className="app-field setup" />
        <main className="setup-main">
          {alert}
          {folder ? <DataFolderSetup status={folder} onDone={setFolder} /> : <p className="muted loading">Loading…</p>}
        </main>
      </div>
    );
  }

  return (
    <div className="shell">
      <AsciiField className="app-field main" intensity={0.6} />
      <header className="topbar">
        <nav className="tabs" aria-label="Main">
          <span className="brand" aria-hidden="true">
            <span className="brand-mark" /> QA Workbench
          </span>
          {TABS.map((t) => (
            <button key={t} className={t === tab ? 'tab active' : 'tab'} onClick={() => setTab(t)} aria-current={t === tab ? 'page' : undefined}>
              {t}
            </button>
          ))}
        </nav>
        <ProjectSelector list={projects} onSelect={selectProject} onAdd={startAdd} />
        <ThemeToggle />
        <NotificationBell />
      </header>
      <main className="content">
        {alert}
        <ReadOnlyBanner readOnly={folder.readOnly} />
        <DiskBanner />
        <DataFolderWarnings warnings={folder.warnings} />
        <h1 className="page-title">{tab}</h1>
        {tab === 'Config' && projects ? (
          <ProjectsPage list={projects} onChanged={refreshProjects} adding={adding} onAddDone={() => setAdding(false)} />
        ) : tab === 'Test Design' && projects ? (
          projects.selected ? <TestCasesPanel key={projects.selected} slug={projects.selected} /> : <p className="muted">Select a project first.</p>
        ) : tab === 'Settings' ? (
          <SettingsPage />
        ) : (
          <p className="muted">Not built yet.</p>
        )}
      </main>
    </div>
  );
}
