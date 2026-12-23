import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

// Config tab, the project's source repository (FR-04 US-SS-01): read-only copy used as knowledge.
// "Pull now" runs a job (clone the first time, then fetch + fast-forward only). When the pull stops
// for something Re-clone can fix, Re-clone is offered and asks first: it replaces source/ only.
type Status = IpcResponse<'source.status'>;
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 10) : '—');
const KIND: Record<string, string> = { clone: 'First clone', update: 'Pull', reclone: 'Re-clone' };
const MARK: Record<string, string> = { added: 'A', modified: 'M', deleted: 'D', 'type-changed': 'T' };

export function SourcePanel({ slug }: { slug: string }) {
  const [st, setSt] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [showLog, setShowLog] = useState(false);

  const load = useCallback(() => invoke('source.status', { slug }).then(setSt, (e: unknown) => setError(errText(e))), [slug]);
  useEffect(() => {
    void load();
  }, [load]);
  const busy = st?.job?.status === 'queued' || st?.job?.status === 'running';
  // While a pull is queued or running, refresh every second.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => void load(), 1000);
    return () => clearInterval(t);
  }, [busy, load]);

  async function pull(reclone: boolean) {
    setError(null);
    setConfirm(false);
    try {
      const r = await invoke('source.pull', { slug, reclone });
      if (!r.ok) setError(r.error);
      await load();
    } catch (e) {
      setError(errText(e));
    }
  }

  const job = st?.job;
  const last = st?.lastSync;
  return (
    <section className="panel source" aria-label="Source code" data-testid="source">
      <div className="doc-head">
        <h2>Source code</h2>
        {st?.configured && !confirm && (
          <button className="ghost small" onClick={() => void pull(false)} disabled={busy} data-testid="src-pull">
            {busy ? (job?.status === 'queued' ? 'Waiting for the project…' : 'Pulling…') : st.present ? 'Pull now' : 'Clone now'}
          </button>
        )}
      </div>
      <p className="muted small-text">A read-only copy of the application's code, used only as knowledge. QA Workbench never commits or pushes. Secret files and agent configuration are left out (list in Settings).</p>
      {error && <p className="error" role="alert" data-testid="src-error">{error}</p>}
      {st && !st.configured && (
        <p className="muted small-text" data-testid="src-none">No repository configured. Add the repository URL and branch with <strong>Edit</strong> on the project.</p>
      )}
      {st?.configured && (
        <dl className="src-facts">
          <dt>Repository</dt><dd className="mono" data-testid="src-repo">{st.configured.repoUrl}</dd>
          <dt>Branch</dt><dd className="mono">{st.configured.branch}</dd>
          <dt>Commit</dt><dd className="mono" data-testid="src-commit">{st.present ? short(st.lastCommit) : 'not cloned yet'}</dd>
          {last && (
            <>
              <dt>Last pull</dt>
              <dd data-testid="src-last">
                {KIND[last.kind]} {new Date(last.at).toLocaleString()} · {last.from && last.from !== last.to ? `${short(last.from)} → ${short(last.to)} · ` : ''}
                {last.kind === 'update' && last.from === last.to ? 'already up to date' : `${last.changeCount} changed file${last.changeCount === 1 ? '' : 's'}`}
                {last.changeCount > 0 && (
                  <button className="link small-text" onClick={() => setShowFiles((v) => !v)} data-testid="src-files-toggle">{showFiles ? 'hide' : 'show'}</button>
                )}
              </dd>
            </>
          )}
        </dl>
      )}
      {st?.recordError && <p className="error" role="alert">{st.recordError}</p>}
      {showFiles && last && (
        <ul className="src-changes mono" data-testid="src-changes">
          {last.changes.map((c) => (
            <li key={`${c.status}:${c.path}`} className={c.status}><span className="mark">{MARK[c.status]}</span>{c.path}</li>
          ))}
          {last.changeCount > last.changes.length && <li className="muted">… and {last.changeCount - last.changes.length} more</li>}
        </ul>
      )}
      {job && (busy || job.status === 'failed' || job.status === 'cancelled') && (
        <div className={`src-job ${job.status}`} data-testid="src-job">
          <p className="small-text">
            {job.status === 'queued' && 'Waiting: an AI job of this project is running; the pull starts after it.'}
            {job.status === 'running' && `Pulling… ${job.progress !== null ? `${Math.round(job.progress * 100)}%` : ''}`}
            {job.status === 'failed' && <span className="error" data-testid="src-job-error">{job.error}</span>}
            {job.status === 'cancelled' && 'The pull was cancelled.'}
          </p>
          {st?.recloneSuggested && !busy && (
            confirm ? (
              <span className="row-actions" data-testid="src-reclone-confirm">
                <span className="muted small-text">Delete source/ and clone it again? Only source/ is replaced.</span>
                <button className="small" onClick={() => void pull(true)} data-testid="src-reclone-yes">Yes, re-clone</button>
                <button className="ghost small" onClick={() => setConfirm(false)}>No</button>
              </span>
            ) : (
              <button className="ghost small" onClick={() => setConfirm(true)} data-testid="src-reclone">Re-clone…</button>
            )
          )}
          {job.log.length > 0 && (
            <button className="link small-text" onClick={() => setShowLog((v) => !v)}>{showLog ? 'hide log' : 'show log'}</button>
          )}
          {showLog && <pre className="src-log" data-testid="src-log">{job.log.join('\n')}</pre>}
        </div>
      )}
    </section>
  );
}
