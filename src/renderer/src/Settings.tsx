import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';
import { excludeListProblems } from '../../shared/sourceExcludes';
import { AboutPanel, DataFolderPanel } from './SettingsAbout';
import { JiraPanel } from './SettingsJira';
import { WorkbenchPanel } from './SettingsWorkbench';

// Settings tab (FR-17): AI status (F1-06a), identity, run defaults and production blocklists, Jira,
// excluded source files (F1-05b), data folder and About (F1-06b).
export function SettingsPage() {
  return (
    <section className="settings" aria-label="Settings">
      <AiPanel />
      <WorkbenchPanel />
      <JiraPanel />
      <SourceExcludesPanel />
      <DataFolderPanel />
      <AboutPanel />
    </section>
  );
}

type AiStatus = IpcResponse<'ai.status'>;
const SOURCE_LABEL: Record<string, string> = { settings: 'chosen in Settings', install: 'install location', ide: 'IDE extension', path: 'PATH' };

// F1-06a: is AI usable on this machine (Claude Code found, supported version, signed in, G-16)?
function AiPanel() {
  const [st, setSt] = useState<AiStatus | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (f: () => Promise<AiStatus | null>) => {
    setBusy(true);
    setError(null);
    try {
      const r = await f();
      if (r) setSt(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    // First load (busy starts true); later checks go through run().
    invoke('ai.status', { refresh: false }).then(
      (r) => {
        setSt(r);
        setBusy(false);
      },
      (e: unknown) => {
        setError(errText(e));
        setBusy(false);
      },
    );
  }, []);

  const choose = (auto: boolean) =>
    run(async () => {
      const r = await invoke('ai.chooseBinary', { auto });
      if (r.ok) return r.status;
      if (r.error) setError(r.error);
      return null;
    });

  return (
    <section className="panel" aria-label="AI status" data-testid="ai">
      <div className="doc-head">
        <h2>AI: Claude Code</h2>
        <button className="ghost small" onClick={() => void run(() => invoke('ai.status', { refresh: true }))} disabled={busy} data-testid="ai-refresh">
          {busy ? 'Checking…' : 'Check again'}
        </button>
      </div>
      <p className="muted small-text">QA Workbench runs your own Claude Code sign-in for AI jobs. Account details are never read or stored.</p>
      {error && <p className="error" role="alert" data-testid="ai-error">{error}</p>}
      {st && (
        <>
          <p className={`ai-state ${st.available ? 'ok-text' : 'error'}`} data-testid="ai-state">
            {st.available ? 'AI is ready.' : 'AI is off.'}
          </p>
          {st.blockers.length > 0 && (
            <ul className="error small-text" data-testid="ai-blockers">
              {st.blockers.map((b) => <li key={b}>{b}</li>)}
            </ul>
          )}
          {st.warnings.map((w) => <p key={w} className="small-text warn-text" data-testid="ai-warning">{w}</p>)}
          <dl className="src-facts">
            <dt>Program</dt>
            <dd className="mono" data-testid="ai-binary">{st.binary ? st.binary.path : '—'}{st.binary && <span className="muted"> ({SOURCE_LABEL[st.binary.source]})</span>}</dd>
            <dt>Version</dt>
            <dd data-testid="ai-version">{st.version ?? '—'} <span className="muted small-text">(supported from {st.min}; tested up to {st.maxTested})</span></dd>
            <dt>Signed in</dt>
            <dd data-testid="ai-auth">{st.auth === 'signed-in' ? `Yes${st.authMethod ? ` (${st.authMethod})` : ''}` : st.auth === 'signed-out' ? 'No' : 'Unknown'}</dd>
            <dt>Checked</dt>
            <dd>{new Date(st.checkedAt).toLocaleString()}</dd>
          </dl>
          <div className="row-actions ai-actions">
            <button className="ghost small" onClick={() => void choose(false)} disabled={busy} data-testid="ai-choose">Choose program…</button>
            {(st.binary?.source === 'settings' || st.binaryProblem) && (
              <button className="ghost small" onClick={() => void choose(true)} disabled={busy} data-testid="ai-auto">Use automatic detection</button>
            )}
          </div>
          <h3 className="panel-title ai-sub">Personal Claude instructions</h3>
          {st.personal.exclusionVerified ? (
            <p className="small-text muted" data-testid="ai-personal">Your personal instructions (~/.claude/CLAUDE.md) are not used by QA Workbench jobs on this system (verified).</p>
          ) : st.personal.exists ? (
            <label className="small-text check" data-testid="ai-personal">
              <input type="checkbox" checked={st.personal.accepted} disabled={busy} onChange={(e) => void run(() => invoke('ai.setPersonalInstructions', { accepted: e.target.checked }))} data-testid="ai-personal-accept" />
              Your personal Claude instructions (~/.claude/CLAUDE.md) apply to QA Workbench jobs. Leave unchecked to keep AI jobs off on this system.
            </label>
          ) : (
            <p className="small-text muted" data-testid="ai-personal">No personal instructions file (~/.claude/CLAUDE.md) found.</p>
          )}
        </>
      )}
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
