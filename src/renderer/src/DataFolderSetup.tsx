import { useState, type FormEvent } from 'react';
import { invoke } from './api';
import type { DataFolderStatusDto, IpcResponse } from '../../shared/ipc';

type Choice = Extract<IpcResponse<'dataFolder.choose'>, { canceled: false }>;

// First start (FRS §3.2): pick the data folder and record who this QA is.
export function DataFolderSetup({ status, onDone }: { status: DataFolderStatusDto; onDone: (s: DataFolderStatusDto) => void }) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const folder = choice?.path ?? status.defaultDataRoot;
  const existing = choice?.check.ok === true && choice.check.state === 'existing';
  const blocked = choice?.check.ok === false ? choice.check.reason : null;
  const identityOk = existing || (name.trim().length > 0 && /^[A-Za-z0-9]{2,8}$/.test(code));

  async function choose() {
    setError(null);
    try {
      const r = await invoke('dataFolder.choose', {});
      if (!r.canceled) setChoice(r);
    } catch (e) {
      setError(String(e));
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('dataFolder.initialize', { dataRoot: folder, qaIdentity: existing ? undefined : { name: name.trim(), code } });
      if (r.ok) onDone(r.status);
      else setError(r.reason);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="setup" onSubmit={submit} aria-labelledby="setup-title">
      <h1 id="setup-title">Set up your data folder</h1>
      <p className="muted">QA Workbench keeps your apps, test cases, scripts and run results in one folder on this computer.</p>
      {status.error && <p className="error" role="alert">{status.error}</p>}

      <label className="field">
        <span>Data folder</span>
        <span className="folder-row">
          <code data-testid="setup-folder">{folder}</code>
          <button type="button" onClick={choose}>Choose…</button>
        </span>
      </label>
      {blocked && <p className="error" role="alert">{blocked}</p>}
      {existing && <p className="muted">This folder already holds QA Workbench data; it will be used as it is.</p>}

      {!existing && (
        <>
          <label className="field">
            <span>Your name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} autoFocus />
          </label>
          <label className="field">
            <span>Short code (2–8 letters or digits, used to tag your test data)</span>
            <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={8} pattern="[A-Za-z0-9]{2,8}" />
          </label>
        </>
      )}

      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={busy || !!blocked || !identityOk}>
        {existing ? 'Use this folder' : 'Create data folder'}
      </button>
    </form>
  );
}

export function DataFolderWarnings({ warnings }: { warnings: DataFolderStatusDto['warnings'] }) {
  if (warnings.length === 0) return null;
  return (
    <div className="warnings" role="status">
      {warnings.map((w) =>
        w.kind === 'synced-folder' ? (
          <p key="sync">
            The data folder is inside {w.provider}. Cloud sync can lock or duplicate files while tests run; a folder outside synced storage is safer.
          </p>
        ) : (
          <p key={w.path}>
            Found <code>{w.path}</code>. Claude reads CLAUDE.md files above the data folder, so this file can change how test cases and scripts are written. Move or rename it.
          </p>
        ),
      )}
    </div>
  );
}

// FR-18 AC4: data from a newer app version opens read-only.
export function ReadOnlyBanner({ readOnly }: { readOnly: DataFolderStatusDto['readOnly'] }) {
  if (!readOnly) return null;
  const newest = Math.max(...readOnly.files.map((f) => f.found));
  return (
    <div className="readonly" role="alert" data-testid="readonly">
      <p>
        <strong>Read-only.</strong> This data folder holds data saved by a newer QA Workbench (data format {newest}; this app supports {readOnly.supportedVersion}).
        You can look at everything, but nothing can be saved until you update QA Workbench.
      </p>
      <details>
        <summary>Files from the newer version ({readOnly.files.length})</summary>
        <ul>{readOnly.files.map((f) => <li key={f.relPath}><code>{f.relPath}</code> (format {f.found})</li>)}</ul>
      </details>
    </div>
  );
}
