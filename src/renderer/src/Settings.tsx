import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';
import { excludeListProblems } from '../../shared/sourceExcludes';
import { AiPanel } from './AiProviders';
import { DataFolderPanel } from './SettingsAbout';
import { JiraPanel } from './SettingsJira';
import { WorkbenchPanel } from './SettingsWorkbench';

// Settings tab (FR-17): AI providers (F1-06a, UA-10, UA-12: AiProviders.tsx), identity, run defaults and production blocklists, Jira,
// excluded source files (F1-05b) and the data folder (F1-06b). The About facts moved to the About tab (About.tsx).
export function SettingsPage() {
  return (
    <section className="settings" aria-label="Settings">
      <AiPanel />
      <WorkbenchPanel />
      <JiraPanel />
      <SourceExcludesPanel />
      <DataFolderPanel />
    </section>
  );
}

type Excludes = IpcResponse<'source.excludes'>;
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);
const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);

function SourceExcludesPanel() {
  const [cur, setCur] = useState<Excludes | null>(null);
  const [text, setText] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(
    () =>
      invoke('source.excludes', {}).then(
        (x) => {
          setCur(x);
          setText(x.patterns.join('\n'));
          setConflict(false);
          setErrors([]);
        },
        (e: unknown) => setErrors([errText(e)]),
      ),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const dirty = !!cur && lines(text).join('\n') !== cur.patterns.join('\n');
  const local = excludeListProblems(lines(text));

  async function save() {
    if (!cur) return;
    setNotice(null);
    setSaving(true);
    try {
      const r = await invoke('source.saveExcludes', { patterns: lines(text), expectedHash: cur.hash });
      if (r.ok) {
        await load();
        setNotice('Saved. Each project applies the list at its next pull.');
      } else {
        setErrors(r.errors);
        setConflict(r.conflict);
      }
    } catch (e) {
      setErrors([errText(e)]);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel" aria-label="Excluded source files" data-testid="excludes">
      <div className="doc-head">
        <h2>Source code: excluded files</h2>
      </div>
      <p className="muted small-text">
        Files matching these patterns are never written to a project's <span className="mono">source/</span> copy, so AI jobs cannot read them. One pattern per line: a name such as{' '}
        <span className="mono">.env*</span> matches in every folder, <span className="mono">config/prod.yml</span> is relative to the repository root, a trailing <span className="mono">/</span> means a folder.
      </p>
      {cur && (
        <>
          <p className="small-text">
            Always excluded (agent configuration):{' '}
            {cur.fixed.map((p) => (
              <span key={p} className="chip mono" data-testid="excludes-fixed">{p}</span>
            ))}
          </p>
          <textarea
            className="mono excludes-text"
            rows={Math.min(18, Math.max(6, lines(text).length + 2))}
            value={text}
            spellCheck={false}
            aria-label="Excluded file patterns"
            onChange={(e) => {
              setText(e.target.value);
              setNotice(null);
              setErrors([]);
            }}
            data-testid="excludes-text"
          />
          {local.length > 0 && (
            <ul className="error small-text" data-testid="excludes-problems">
              {local.map((m) => <li key={m}>{m}</li>)}
            </ul>
          )}
          {errors.length > 0 && (
            <div className="error small-text" role="alert" data-testid="excludes-error">
              {errors.map((m) => <p key={m}>{m}</p>)}
              {conflict && <button className="ghost small" onClick={() => void load()}>Reload</button>}
            </div>
          )}
          {notice && <p className="small-text ok-text" data-testid="excludes-notice">{notice}</p>}
          <div className="row-actions excludes-actions">
            <button className="small" onClick={() => void save()} disabled={!dirty || saving || local.length > 0} data-testid="excludes-save">
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button className="ghost small" onClick={() => setText(cur.defaults.join('\n'))} disabled={text === cur.defaults.join('\n')} data-testid="excludes-defaults">
              Reset to defaults
            </button>
            {dirty && <button className="ghost small" onClick={() => setText(cur.patterns.join('\n'))}>Undo changes</button>}
          </div>
        </>
      )}
      {!cur && errors.length > 0 && <p className="error" role="alert">{errors[0]}</p>}
    </section>
  );
}
