import { Fragment, useCallback, useEffect, useState, type FormEvent } from 'react';
import { invoke } from './api';
import type { IpcResponse, ReleaseAiKindDto, ReleaseDto } from '../../shared/ipc';

// Config tab, release notes of the selected project (FR-03 US-RN-01, PRD F-04).
// One release is on staging at a time: before another goes on staging the QA is told which one will be
// marked released, and confirms (AC4). Notes received before deployment are "incoming" (AC3).
type Status = ReleaseDto['status'];
type AiStatus = IpcResponse<'releases.ai.status'>;
type AiRelease = AiStatus['releases'][string];
type AiKind = 'delta' | 'impact';
type ReviewView = Extract<IpcResponse<'releases.review.view'>, { ok: true }>;
const STATUS_LABEL: Record<Status, string> = { incoming: 'incoming', 'on-staging': 'on staging', released: 'released', 'rolled-back': 'rolled back' };
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function ReleasesPanel({ slug }: { slug: string }) {
  const [data, setData] = useState<{ releases: ReleaseDto[]; error: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [ai, setAi] = useState<AiStatus | null>(null);

  const loadAi = useCallback(() => invoke('releases.ai.status', { slug }).then(setAi, (e: unknown) => setError(errText(e))), [slug]);
  const refresh = useCallback(async () => {
    try {
      setData(await invoke('releases.list', { slug }));
      await loadAi();
    } catch (e) {
      setError(errText(e));
    }
  }, [slug, loadAi]);
  // A project switch remounts this panel (key={slug}).
  useEffect(() => {
    invoke('releases.list', { slug }).then(setData, (e: unknown) => setError(errText(e)));
    void loadAi();
  }, [slug, loadAi]);
  // While an AI job is queued or running, refresh every second.
  const aiBusy = !!ai && Object.values(ai.releases).some((x) => [x.delta, x.impact].some((k) => k.job?.status === 'queued' || k.job?.status === 'running'));
  useEffect(() => {
    if (!aiBusy) return;
    const t = setInterval(() => void loadAi(), 1000);
    return () => clearInterval(t);
  }, [aiBusy, loadAi]);

  const releases = data?.releases ?? [];
  const onStaging = releases.find((r) => r.status === 'on-staging') ?? null;
  const changed = async (msg: string) => {
    setNotice(msg);
    setAdding(false);
    await refresh();
  };

  return (
    <section className="panel releases" aria-label="Release notes" data-testid="releases">
      <div className="doc-head">
        <h2>Release notes</h2>
        {!adding && data && !data.error && (
          <button className="ghost small" onClick={() => (setNotice(null), setAdding(true))} data-testid="rel-add">Add release…</button>
        )}
      </div>
      <p className="muted small-text">
        {onStaging ? <>On staging now: <strong data-testid="rel-on-staging">{onStaging.label}</strong>.</> : 'No release is on staging.'} Tests and results are tied to the release on staging.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      {data?.error && <p className="error" role="alert">{data.error}</p>}
      {notice && <p className="note ok" role="status" data-testid="rel-notice">{notice}</p>}
      {adding && <AddForm slug={slug} releases={releases} onStaging={onStaging} onCancel={() => setAdding(false)} onDone={changed} />}
      {data && !data.error && releases.length === 0 && !adding && <p className="muted small-text">No releases yet.</p>}
      {releases.length > 0 && (
        <table className="doc-table rel-table" data-testid="rel-table">
          <thead>
            <tr><th>Release</th><th>Staging date</th><th>Build</th><th>Notes</th><th>Status</th><th /></tr>
          </thead>
          <tbody>
            {releases.map((r) => (
              <Fragment key={r.id}>
                <ReleaseRow slug={slug} r={r} releases={releases} onStaging={onStaging} onChanged={changed} />
                {ai?.releases[r.id] && <AiRow slug={slug} r={r} ai={ai.releases[r.id]!} onChanged={loadAi} />}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function ReleaseRow({ slug, r, releases, onStaging, onChanged }: {
  slug: string;
  r: ReleaseDto;
  releases: ReleaseDto[];
  onStaging: ReleaseDto | null;
  onChanged: (msg: string) => Promise<void>;
}) {
  const [asking, setAsking] = useState<Exclude<Status, 'incoming'> | null>(null);
  const [date, setDate] = useState(r.stagingDeployedOn);
  const [error, setError] = useState<string | null>(null);
  const parent = r.parent ? releases.find((x) => x.id === r.parent) : undefined;
  const other = onStaging && onStaging.id !== r.id ? onStaging : null;

  async function go(status: Exclude<Status, 'incoming'>) {
    setError(null);
    try {
      const res = await invoke('releases.setStatus', {
        slug, id: r.id, status,
        ...(r.status === 'incoming' && status === 'on-staging' ? { stagingDeployedOn: date } : {}),
        ...(status === 'on-staging' && other ? { confirmPrevious: true } : {}),
      });
      setAsking(null);
      if (!res.ok) return setError(res.error);
      await onChanged(`"${r.label}" is now ${STATUS_LABEL[status]}${res.released.length ? `; ${releases.filter((x) => res.released.includes(x.id)).map((x) => `"${x.label}"`).join(', ')} marked released` : ''}.`);
    } catch (e) {
      setError(errText(e));
    }
  }

  const actions: { status: Exclude<Status, 'incoming'>; label: string }[] =
    r.status === 'incoming' ? [{ status: 'on-staging', label: 'Deployed to staging…' }]
    : r.status === 'on-staging' ? [{ status: 'released', label: 'Released' }, { status: 'rolled-back', label: 'Rolled back' }]
    : r.status === 'released' ? [{ status: 'on-staging', label: 'Back on staging' }, { status: 'rolled-back', label: 'Rolled back' }]
    : [{ status: 'on-staging', label: 'Back on staging' }];
  // Asked first: going on staging (date for incoming, or another release gets released) and rolling back.
  const needsAsk = (s: Exclude<Status, 'incoming'>) => s === 'rolled-back' || (s === 'on-staging' && (r.status === 'incoming' || !!other));

  return (
    <tr className={r.status} data-testid={`rel-${r.id}`}>
      <td>
        <span className="rel-label">{r.label}</span>
        <span className="muted mono file">{r.location}</span>
        {parent && <span className="muted small-text block">Hotfix of {parent.label}</span>}
        {r.jiraFixVersion && <span className="muted small-text block">Jira fix version: {r.jiraFixVersion}</span>}
      </td>
      <td className="mono">{r.stagingDeployedOn}{r.status === 'incoming' && <span className="muted small-text block">planned</span>}</td>
      <td>{r.buildLabel ?? <span className="muted">—</span>}</td>
      <td>
        <span className="small-text">{r.noteType}</span>
        {r.files.map((f) => <span key={f} className="muted mono file">{f}</span>)}
      </td>
      <td><span className={`badge ${r.status}`}>{STATUS_LABEL[r.status]}</span></td>
      <td className="row-end">
        <div className="doc-actions">
          {asking ? (
            <span className="row-actions" data-testid="rel-confirm">
              {asking === 'on-staging' && r.status === 'incoming' && (
                <label className="inline-date">Deployed on <input type="date" value={date} onChange={(e) => setDate(e.target.value)} data-testid="rel-confirm-date" /></label>
              )}
              <span className="muted small-text">
                {asking === 'rolled-back'
                  ? `Mark "${r.label}" rolled back?`
                  : other ? `"${other.label}" will be marked released.` : `Put "${r.label}" on staging?`}
              </span>
              <button className="small" onClick={() => void go(asking)} disabled={!date} data-testid="rel-yes">Yes</button>
              <button className="ghost small" onClick={() => setAsking(null)}>No</button>
            </span>
          ) : (
            actions.map((a) => (
              <button key={a.status} className="ghost small" onClick={() => (needsAsk(a.status) ? setAsking(a.status) : void go(a.status))} data-testid={`rel-to-${a.status}`}>
                {a.label}
              </button>
            ))
          )}
        </div>
        {error && <p className="error small-text" role="alert">{error}</p>}
      </td>
    </tr>
  );
}

const KIND_LABEL: Record<AiKind, string> = { delta: 'Changes', impact: 'Test impact' };
const JOB_TEXT: Record<string, string> = { queued: 'waiting for the project…', running: 'running…', succeeded: 'done', failed: 'failed', cancelled: 'cancelled' };

// The release's AI tasks (FR-03 US-RN-02): extract the changes (delta.yaml), then, once they are
// approved, propose the test impact (test-impact.md). Both end as proposals that wait for review.
function AiRow({ slug, r, ai, onChanged }: { slug: string; r: ReleaseDto; ai: AiRelease; onChanged: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const busy = (k: ReleaseAiKindDto) => !!k.job && (k.job.status === 'queued' || k.job.status === 'running' || k.job.status === 'waiting-for-user');

  async function act(fn: () => Promise<{ ok: boolean; error?: string }>) {
    setError(null);
    try {
      const res = await fn();
      if (!res.ok) setError(res.error ?? 'Not possible now.');
      await onChanged();
    } catch (e) {
      setError(errText(e));
    }
  }
  const start = (kind: AiKind) => act(() => invoke('releases.ai.start', { slug, id: r.id, kind }));

  return (
    <tr className="rel-ai" data-testid={`rel-ai-${r.id}`}>
      <td colSpan={6}>
        <div className="rel-ai-actions">
          <button className="ghost small" onClick={() => void start('delta')} disabled={busy(ai.delta) || r.files.length === 0} data-testid="rel-ai-delta">
            Extract changes (AI)
          </button>
          <button className="ghost small" onClick={() => void start('impact')} disabled={busy(ai.impact) || !ai.hasDelta}
            title={ai.hasDelta ? undefined : 'Approve the extracted changes first'} data-testid="rel-ai-impact">
            Propose test impact (AI)
          </button>
          <span className="muted small-text">
            {ai.hasDelta ? 'delta.yaml approved' : 'no approved changes yet'}{ai.hasImpact ? ' · test-impact.md approved' : ''}
          </span>
        </div>
        {(['delta', 'impact'] as const).map((k) => (
          <AiKindLine key={k} slug={slug} kind={k} st={ai[k]} act={act} staleImpact={k === 'delta' && ai.hasImpact} onReviewed={onChanged} />
        ))}
        {error && <p className="error small-text" role="alert" data-testid="rel-ai-error">{error}</p>}
      </td>
    </tr>
  );
}

function AiKindLine({ slug, kind, st, act, staleImpact, onReviewed }: {
  slug: string;
  kind: AiKind;
  st: ReleaseAiKindDto;
  act: (fn: () => Promise<{ ok: boolean; error?: string }>) => Promise<void>;
  /** Approving new changes leaves the approved test impact based on the old ones. */
  staleImpact: boolean;
  onReviewed: () => Promise<void>;
}) {
  const [showLog, setShowLog] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const job = st.job;
  if (!job && st.pending.length === 0 && !done) return null;
  const parked = job?.status === 'waiting-for-user' ? job.parked : null;
  return (
    <div className="rel-ai-line small-text" data-testid={`rel-ai-${kind}-line`}>
      <strong>{KIND_LABEL[kind]}:</strong>{' '}
      {job && (
        <>
          {parked ? (
            <span className="warn-text" data-testid={`rel-ai-${kind}-parked`}>
              {parked.message}{parked.until ? ` (from ${new Date(parked.until).toLocaleString()})` : ''}
            </span>
          ) : (
            <span className={job.status === 'failed' ? 'error' : undefined} data-testid={`rel-ai-${kind}-status`}>
              {JOB_TEXT[job.status] ?? job.status}{job.status === 'failed' && job.error ? `: ${job.error}` : ''}
            </span>
          )}{' '}
          {parked && (
            <button className="small" onClick={() => void act(() => invoke('releases.ai.retry', { slug, jobId: job.id }))} data-testid={`rel-ai-${kind}-retry`}>Retry</button>
          )}{' '}
          {(job.status === 'queued' || job.status === 'running' || parked) && (
            <button className="ghost small" onClick={() => void act(() => invoke('releases.ai.cancel', { slug, jobId: job.id }))} data-testid={`rel-ai-${kind}-cancel`}>Cancel</button>
          )}{' '}
          {job.log.length > 0 && (
            <button className="link small-text" onClick={() => setShowLog((v) => !v)}>{showLog ? 'hide log' : 'show log'}</button>
          )}
        </>
      )}
      {st.pending.length > 0 && (
        <span className="muted block" data-testid={`rel-ai-${kind}-pending`}>
          {st.pending.length === 1 ? '1 proposal' : `${st.pending.length} proposals`} waiting for review:
          {st.pending.map((p) => (
            <span key={p.id} className="rel-ai-proposal">
              {' '}{new Date(p.createdAt).toLocaleString()}{' '}
              <button className="small" onClick={() => (setDone(null), setReviewing(p.id))} disabled={reviewing === p.id} data-testid={`rel-ai-${kind}-review`}>Review</button>
            </span>
          ))}
        </span>
      )}
      {done && <span className="note ok block" role="status" data-testid={`rel-ai-${kind}-done`}>{done}</span>}
      {showLog && job && <pre className="src-log" data-testid={`rel-ai-${kind}-log`}>{job.log.join('\n')}</pre>}
      {reviewing && (
        <ReviewBox key={reviewing} slug={slug} kind={kind} proposalId={reviewing} staleImpact={staleImpact} onClose={() => setReviewing(null)}
          onDone={async (msg) => (setReviewing(null), setDone(msg), await onReviewed())} />
      )}
    </div>
  );
}

// Review of one release proposal (F2-03b, FRS §3.6): the QA reads the file, may compare it with the
// version approved now, and approves or rejects it. The decision quotes the hash that was shown.
function ReviewBox({ slug, kind, proposalId, staleImpact, onClose, onDone }: {
  slug: string;
  kind: AiKind;
  proposalId: string;
  staleImpact: boolean;
  onClose: () => void;
  onDone: (msg: string) => Promise<void>;
}) {
  const [view, setView] = useState<ReviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [showApproved, setShowApproved] = useState(false);

  // State is set only in the callbacks (no synchronous setState in the effect).
  const fetchView = useCallback(
    () => invoke('releases.review.view', { slug, kind, proposalId }).then((r) => (r.ok ? setView(r) : setError(r.error)), (e: unknown) => setError(errText(e))),
    [slug, kind, proposalId],
  );
  useEffect(() => void fetchView(), [fetchView]);
  const reload = () => (setError(null), void fetchView());

  async function decide(decision: 'approved' | 'rejected') {
    if (!view) return;
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('releases.review.decide', { slug, kind, proposalId, contentHash: view.contentHash, decision, ...(note.trim() ? { note } : {}) });
      if (!r.ok) return setError(r.error);
      await onDone(decision === 'approved' ? `${view.file} approved and placed in the release folder.` : 'Proposal rejected.');
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const pending = view?.status === 'pending-approval';
  return (
    <div className="rel-review" data-testid="rel-review">
      {!view && !error && <p className="muted small-text">Loading…</p>}
      {view && (
        <>
          <p className="small-text">
            <strong>{view.file}</strong> proposed for <strong>{view.releaseLabel}</strong> on {new Date(view.createdAt).toLocaleString()}
            {!pending && <span className="muted"> · {view.status}</span>}
          </p>
          {!view.intact && (
            <p className="error small-text" role="alert" data-testid="rel-review-damaged">This proposal was changed after the AI job wrote it. It can only be rejected.</p>
          )}
          {view.fallback && <p className="note warn-text small-text" data-testid="rel-review-fallback">{view.fallback.warning}</p>}
          <pre className="rel-review-text" data-testid="rel-review-text">{view.text}</pre>
          {view.approvedText !== null && (
            <>
              <button className="link small-text" onClick={() => setShowApproved((v) => !v)} data-testid="rel-review-compare">
                {showApproved ? 'hide the version approved now' : 'show the version approved now (it will be replaced)'}
              </button>
              {showApproved && <pre className="rel-review-text muted" data-testid="rel-review-approved">{view.approvedText}</pre>}
            </>
          )}
          {kind === 'delta' && staleImpact && pending && (
            <p className="note warn-text small-text" data-testid="rel-review-stale">The approved test-impact.md was made from the changes approved now. After approving these, propose the test impact again.</p>
          )}
          {pending && (
            <label className="field"><span className="label">Note <span className="hint">optional, kept with the decision</span></span>
              <input value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} data-testid="rel-review-note" /></label>
          )}
        </>
      )}
      {error && <p className="error small-text" role="alert" data-testid="rel-review-error">{error}</p>}
      <div className="actions">
        {pending && (
          <>
            <button className="primary small" onClick={() => void decide('approved')} disabled={busy || !view.intact} data-testid="rel-review-approve">Approve</button>
            <button className="small" onClick={() => void decide('rejected')} disabled={busy} data-testid="rel-review-reject">Reject</button>
          </>
        )}
        {error && <button className="ghost small" onClick={reload} disabled={busy} data-testid="rel-review-reload">Reload</button>}
        <button className="ghost small" onClick={onClose} disabled={busy} data-testid="rel-review-close">Close</button>
      </div>
    </div>
  );
}

function AddForm({ slug, releases, onStaging, onCancel, onDone }: {
  slug: string;
  releases: ReleaseDto[];
  onStaging: ReleaseDto | null;
  onCancel: () => void;
  onDone: (msg: string) => Promise<void>;
}) {
  const [label, setLabel] = useState('');
  const [date, setDate] = useState(today());
  const [buildLabel, setBuildLabel] = useState('');
  const [status, setStatus] = useState<'incoming' | 'on-staging' | 'released'>('on-staging');
  const [noteType, setNoteType] = useState<'delta' | 'cumulative'>('delta');
  const [parent, setParent] = useState('');
  const [jira, setJira] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parents = releases.filter((r) => r.status !== 'incoming');
  const replaces = status === 'on-staging' ? onStaging : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const opt = (s: string) => (s.trim() ? s.trim() : undefined);
      const r = await invoke('releases.pickAndAdd', {
        slug, label, stagingDeployedOn: date, status, noteType,
        buildLabel: opt(buildLabel), parent: parent || undefined, jiraFixVersion: opt(jira),
        ...(replaces ? { confirmPrevious: true } : {}),
      });
      if (r.cancelled) return;
      if ('error' in r) return setError(r.error);
      await onDone(`Added "${r.release.label}" (${STATUS_LABEL[r.release.status]}) in ${r.release.location}${r.released.length ? `; "${replaces?.label ?? r.released.join(', ')}" marked released` : ''}.`);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="upload-form" onSubmit={submit} data-testid="rel-form">
      <div className="form-grid">
        <label className="field"><span className="label">Label <span className="hint">any versioning, e.g. Sprint 14, v2.4.1</span></span>
          <input value={label} maxLength={200} onChange={(e) => setLabel(e.target.value)} required data-testid="rel-label" /></label>
        <label className="field"><span className="label">Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} data-testid="rel-status">
            <option value="incoming">Incoming (not deployed yet)</option>
            <option value="on-staging">On staging now</option>
            <option value="released">Released (record an older release)</option>
          </select></label>
        <label className="field"><span className="label">{status === 'incoming' ? 'Planned staging date' : 'Staging date'}</span>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required data-testid="rel-date" /></label>
        <label className="field"><span className="label">Build label <span className="hint">optional</span></span>
          <input value={buildLabel} maxLength={200} onChange={(e) => setBuildLabel(e.target.value)} placeholder="build 512" data-testid="rel-build" /></label>
        <label className="field"><span className="label">Notes are</span>
          <select value={noteType} onChange={(e) => setNoteType(e.target.value as typeof noteType)} data-testid="rel-type">
            <option value="delta">Delta (only this release's changes)</option>
            <option value="cumulative">Cumulative (all changes so far)</option>
          </select></label>
        <label className="field"><span className="label">Hotfix of <span className="hint">optional</span></span>
          <select value={parent} onChange={(e) => setParent(e.target.value)} data-testid="rel-parent">
            <option value="">— not a hotfix —</option>
            {parents.map((p) => <option key={p.id} value={p.id}>{p.label} ({p.stagingDeployedOn})</option>)}
          </select></label>
        <label className="field"><span className="label">Jira fix version <span className="hint">optional</span></span>
          <input value={jira} maxLength={200} onChange={(e) => setJira(e.target.value)} data-testid="rel-jira" /></label>
      </div>
      {status === 'incoming' && <p className="note small-text">Stored in release-notes/_incoming/ until you mark it deployed to staging.</p>}
      {replaces && (
        <p className="note warn-text" data-testid="rel-replaces">"{replaces.label}" is on staging now and will be marked released.</p>
      )}
      {error && <p className="error" role="alert" data-testid="rel-error">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !label.trim() || !date} data-testid="rel-choose">{busy ? 'Adding…' : 'Choose notes file…'}</button>
        <button type="button" className="ghost" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}
