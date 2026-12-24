import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

// Settings (F1-06b, FR-17 AC2): Jira site, email and API token. The token is write-only: the field is
// always empty, and the page only learns whether one is stored. Test connection runs in the main process.
type View = IpcResponse<'jira.get'>;
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);

export function JiraPanel() {
  const [view, setView] = useState<View | null>(null);
  const [site, setSite] = useState('');
  const [email, setEmail] = useState('');
  const [token, setToken] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const show = useCallback((v: View) => {
    setView(v);
    setSite(v.siteUrl ?? '');
    setEmail(v.email ?? '');
    setToken('');
  }, []);
  useEffect(() => {
    invoke('jira.get', {}).then(show, (e: unknown) => setErrors([errText(e)]));
  }, [show]);

  async function step<T>(f: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    setErrors([]);
    setResult(null);
    try {
      return await f();
    } catch (e) {
      setErrors([errText(e)]);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    step(async () => {
      const r = await invoke('jira.save', { siteUrl: site, email, ...(token.trim() ? { token } : {}) });
      if (r.ok) {
        show(r.view);
        setResult({ ok: true, text: 'Saved.' });
      } else setErrors(r.errors);
    });
  const test = () =>
    step(async () => {
      const r = await invoke('jira.test', {});
      setResult(r.ok ? { ok: true, text: `Connected${r.displayName ? ` as ${r.displayName}` : ''}.` } : { ok: false, text: r.error });
    });
  const clear = () =>
    step(async () => {
      setConfirmClear(false);
      show(await invoke('jira.clear', {}));
      setResult({ ok: true, text: 'Jira settings and token removed from this computer.' });
    });

  const dirty = !!view && (site !== (view.siteUrl ?? '') || email !== (view.email ?? '') || token.trim() !== '');
  const tokenText = view?.token === 'ok' ? 'stored (encrypted on this computer)' : view?.token === 'unreadable' ? 'cannot be used; enter it again' : 'not stored';

  return (
    <section className="panel" aria-label="Jira" data-testid="jira">
      <h2>Jira</h2>
      <p className="muted small-text">
        Your own Atlassian account, used only by QA Workbench itself to search and create bugs. The API token is stored encrypted on this computer and is never given to the AI, test runs or logs.
      </p>
      {view && (
        <>
          <div className="settings-grid">
            <label className="field">
              <span>Site</span>
              <input className="mono" placeholder="https://yourteam.atlassian.net" value={site} onChange={(e) => setSite(e.target.value)} data-testid="jira-site" />
            </label>
            <label className="field">
              <span>Email</span>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" data-testid="jira-email" />
            </label>
            <label className="field">
              <span>API token <span className="muted small-text">({tokenText})</span></span>
              <input type="password" value={token} placeholder={view.token === 'ok' ? 'leave empty to keep the stored token' : 'paste the token from id.atlassian.com'} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} data-testid="jira-token" />
            </label>
          </div>
          {view.tokenProblem && <p className="small-text warn-text" data-testid="jira-token-problem">The stored token {view.tokenProblem}.</p>}
          {errors.length > 0 && (
            <div className="error small-text" role="alert" data-testid="jira-errors">
              {errors.map((m) => <p key={m}>{m}</p>)}
            </div>
          )}
          {result && <p className={`small-text ${result.ok ? 'ok-text' : 'error'}`} role="status" data-testid="jira-result">{result.text}</p>}
          {confirmClear ? (
            <div className="row-actions ai-actions" data-testid="jira-clear-confirm">
              <span className="small-text">Remove the Jira site, email and token from this computer?</span>
              <button className="small" onClick={() => void clear()} data-testid="jira-clear-yes">Yes, remove</button>
              <button className="ghost small" onClick={() => setConfirmClear(false)}>No</button>
            </div>
          ) : (
            <div className="row-actions ai-actions">
              <button className="small" onClick={() => void save()} disabled={!dirty || busy} data-testid="jira-save">Save</button>
              <button className="ghost small" onClick={() => void test()} disabled={busy || dirty || !view.siteUrl || view.token !== 'ok'} title={dirty ? 'Save first' : undefined} data-testid="jira-test">
                {busy ? 'Working…' : 'Test connection'}
              </button>
              {(view.siteUrl || view.token !== 'missing') && <button className="ghost small" onClick={() => setConfirmClear(true)} disabled={busy} data-testid="jira-clear">Remove…</button>}
            </div>
          )}
        </>
      )}
      {!view && errors[0] && <p className="error">{errors[0]}</p>}
    </section>
  );
}
