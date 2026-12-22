import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { invoke } from './api';
import type { ReleaseDto } from '../../shared/ipc';

// Config tab, release notes of the selected project (FR-03 US-RN-01, PRD F-04).
// One release is on staging at a time: before another goes on staging the QA is told which one will be
// marked released, and confirms (AC4). Notes received before deployment are "incoming" (AC3).
type Status = ReleaseDto['status'];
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

  const refresh = useCallback(async () => {
    try {
      setData(await invoke('releases.list', { slug }));
    } catch (e) {
      setError(errText(e));
    }
  }, [slug]);
  // A project switch remounts this panel (key={slug}).
  useEffect(() => {
    invoke('releases.list', { slug }).then(setData, (e: unknown) => setError(errText(e)));
  }, [slug]);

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
              <ReleaseRow key={r.id} slug={slug} r={r} releases={releases} onStaging={onStaging} onChanged={changed} />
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
