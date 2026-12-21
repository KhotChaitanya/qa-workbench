import { useEffect, useState } from 'react';
import { invoke } from './api';
import { DataFolderSetup, DataFolderWarnings, ReadOnlyBanner } from './DataFolderSetup';
import type { DataFolderStatusDto, IpcResponse } from '../../shared/ipc';

// Tabs from design §1. Each becomes a feature module in later tasks.
export const TABS = ['Config', 'Knowledge', 'Test Design', 'Automation', 'Run', 'Results', 'Dashboard', 'Explore', 'Settings'] as const;
type Tab = (typeof TABS)[number];

export function App() {
  const [tab, setTab] = useState<Tab>('Config');
  const [info, setInfo] = useState<IpcResponse<'app.info'> | null>(null);
  const [folder, setFolder] = useState<DataFolderStatusDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    invoke('app.info', {}).then(setInfo, (e: unknown) => setError(String(e)));
    invoke('dataFolder.status', {}).then(setFolder, (e: unknown) => setError(String(e)));
  }, []);

  const footer = (
    <footer className="status" data-testid="status">
      {error ? `IPC error: ${error}` : info ? `QA Workbench ${info.version} · Electron ${info.electron} · SQLite ${info.sqlite} · ${info.platform}${info.packaged ? '' : ' · dev'}` : 'Loading…'}
      {folder?.qaIdentity && <span data-testid="identity">{` · ${folder.qaIdentity.name} (${folder.qaIdentity.code}) · ${folder.dataRoot}`}</span>}
    </footer>
  );

  if (!folder || !folder.initialized) {
    return (
      <div className="shell">
        <div />
        <main className="content">{folder ? <DataFolderSetup status={folder} onDone={setFolder} /> : <p className="muted">Loading…</p>}</main>
        {footer}
      </div>
    );
  }

  return (
    <div className="shell">
      <nav className="tabs" aria-label="Main">
        {TABS.map((t) => (
          <button key={t} className={t === tab ? 'tab active' : 'tab'} onClick={() => setTab(t)} aria-current={t === tab ? 'page' : undefined}>
            {t}
          </button>
        ))}
      </nav>
      <main className="content">
        <ReadOnlyBanner readOnly={folder.readOnly} />
        <DataFolderWarnings warnings={folder.warnings} />
        <h1>{tab}</h1>
        <p className="muted">Not built yet.</p>
      </main>
      {footer}
    </div>
  );
}
