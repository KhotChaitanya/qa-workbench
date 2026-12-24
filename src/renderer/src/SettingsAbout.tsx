import { useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

// Settings (F1-06b): where the data folder is (FR-17 AC3; moving it, AC5, is not built yet) and About
// (FR-17 AC4): versions, and "Check for new release", which opens the GitHub Releases page.
export function DataFolderPanel() {
  const [st, setSt] = useState<IpcResponse<'dataFolder.status'> | null>(null);
  useEffect(() => {
    invoke('dataFolder.status', {}).then(setSt, () => setSt(null));
  }, []);
  return (
    <section className="panel" aria-label="Data folder" data-testid="datafolder">
      <h2>Data folder</h2>
      <dl className="src-facts">
        <dt>Location</dt>
        <dd className="mono" data-testid="datafolder-path">{st?.dataRoot ?? '—'}</dd>
      </dl>
      <p className="muted small-text">Projects, documents, test cases and results live here. Moving it to another place is not available yet.</p>
    </section>
  );
}

export function AboutPanel() {
  const [info, setInfo] = useState<IpcResponse<'app.info'> | null>(null);
  useEffect(() => {
    invoke('app.info', {}).then(setInfo, () => setInfo(null));
  }, []);
  return (
    <section className="panel" aria-label="About" data-testid="about">
      <div className="doc-head">
        <h2>About</h2>
        <button className="ghost small" onClick={() => void invoke('app.openReleases', {})} data-testid="about-releases">Check for new release</button>
      </div>
      {info && (
        <dl className="src-facts">
          <dt>QA Workbench</dt>
          <dd data-testid="about-version">{info.version}{info.packaged ? '' : ' (development build)'}</dd>
          <dt>Data format</dt>
          <dd data-testid="about-format">version {info.dataFormat}</dd>
          <dt>Electron</dt>
          <dd>{info.electron}</dd>
          <dt>Platform</dt>
          <dd>{info.platform}</dd>
        </dl>
      )}
      <p className="muted small-text">The release page opens in your browser; updates are installed by downloading the new release.</p>
    </section>
  );
}
