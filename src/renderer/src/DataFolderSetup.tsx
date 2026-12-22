import { useState, type FormEvent } from 'react';
import { AsciiField } from './AsciiField';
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

  const codeValid = /^[A-Za-z0-9]{2,8}$/.test(code);

  return (
    <div className="setup-screen">
      <div className="setup-glow" aria-hidden="true" />
      <form className="setup-card" onSubmit={submit} aria-labelledby="setup-title">
        <div className="setup-card-art" aria-hidden="true">
          <AsciiField className="setup-card-field" />
        </div>
        <div className="setup-body">
          <p className="eyebrow">
            <span className="pulse" aria-hidden="true" /> QA Workbench · first run
          </p>
          <h1 id="setup-title">Set up your data folder</h1>
          <p className="lede">Your apps, test cases, scripts and run results live in one folder on this computer. Pick where it goes and tell us who you are.</p>
          {status.error && <p className="error" role="alert">{status.error}</p>}

          <div className="field">
            <span className="label">
              <span className="step">01</span> Data folder
            </span>
            <span className="folder-row">
              <code data-testid="setup-folder" title={folder}>
                {folder}
              </code>
              <button type="button" className="ghost" onClick={choose}>
                Choose…
              </button>
            </span>
          </div>
          {blocked && <p className="error" role="alert">{blocked}</p>}
          {existing && <p className="note ok">This folder already holds QA Workbench data. It will be used as it is.</p>}

          {!existing && (
            <>
              <label className="field">
                <span className="label">
                  <span className="step">02</span> Your name
                </span>
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} autoFocus placeholder="Chaitanya Khot" />
              </label>
              <label className="field">
                <span className="label">
                  <span className="step">03</span> Short code
                  <span className="hint">2–8 letters or digits · tags your test data</span>
                </span>
                <span className="code-row">
                  <input
                    className="mono"
                    value={code}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                    maxLength={8}
                    pattern="[A-Za-z0-9]{2,8}"
                    placeholder="CK01"
                    aria-invalid={code.length > 0 && !codeValid}
                  />
                  <span className={code.length === 0 ? 'code-state' : codeValid ? 'code-state ok' : 'code-state bad'} aria-hidden="true">
                    {code.length === 0 ? '' : codeValid ? '✓' : '×'}
                  </span>
                </span>
              </label>
            </>
          )}

          {error && <p className="error" role="alert">{error}</p>}
          <div className="actions">
            <button type="submit" className="primary" disabled={busy || !!blocked || !identityOk}>
              {busy ? 'Setting up…' : existing ? 'Use this folder' : 'Create data folder'}
              <span className="arrow" aria-hidden="true">
                →
              </span>
            </button>
            <span className="fineprint">Tip: keep it outside Google Drive, OneDrive or iCloud.</span>
          </div>
        </div>
      </form>
    </div>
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
