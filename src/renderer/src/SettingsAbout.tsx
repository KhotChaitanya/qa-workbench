import { useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

// Settings (F1-06b): where the data folder is (FR-17 AC3; moving it, AC5, is not built yet). The About
// facts (FR-17 AC4: versions and "Check for new release") moved to the About tab (About.tsx).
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
