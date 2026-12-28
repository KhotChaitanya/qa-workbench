import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import { TestCaseEditor } from './TestCaseEditor';
import { CaseImportBox } from './CaseImport';
import type { IpcResponse } from '../../shared/ipc';

// Test Design tab, test cases of the selected project (FR-06 US-TD-02 AC2-AC3, PRD F-03).
// Lifecycle: draft -> approved -> automated; stale when a linked requirement or flow changes; retired
// when removed. The QA approves, sends back to draft, retires and restores; the app sets automated/stale.
type List = IpcResponse<'testCases.list'>;
type Case = List['cases'][number];
type Status = Case['status'];
type Action = { to: 'approved' | 'draft' | 'retired'; label: string; ask?: boolean };

const STATUSES: Status[] = ['draft', 'approved', 'automated', 'stale', 'retired'];
/** What the QA can do from each status (mirrors the main-process transition table). */
const ACTIONS: Record<Status, Action[]> = {
  draft: [{ to: 'approved', label: 'Approve' }, { to: 'retired', label: 'Retire', ask: true }],
  approved: [{ to: 'draft', label: 'Back to draft' }, { to: 'retired', label: 'Retire', ask: true }],
  automated: [{ to: 'retired', label: 'Retire', ask: true }],
  stale: [{ to: 'approved', label: 'Re-approve' }, { to: 'draft', label: 'Back to draft' }, { to: 'retired', label: 'Retire', ask: true }],
  retired: [{ to: 'draft', label: 'Restore as draft' }],
};
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);

export function TestCasesPanel({ slug }: { slug: string }) {
  const [data, setData] = useState<List | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<Status | 'all'>('all');
  const [query, setQuery] = useState('');
  /** undefined: no editor; null: a new case; a string: that case. */
  const [editing, setEditing] = useState<string | null | undefined>(undefined);
  /** Selected case ids for a bulk action (F2-04c). */
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [importing, setImporting] = useState(false);

  const load = useCallback(() => invoke('testCases.list', { slug }).then(setData, (e: unknown) => setError(errText(e))), [slug]);
  useEffect(() => void load(), [load]);

  const cases = data?.cases ?? [];
  const q = query.trim().toLowerCase();
  const shown = cases.filter((c) => (filter === 'all' || c.status === filter) && (!q || `${c.id} ${c.title} ${c.module}`.toLowerCase().includes(q)));
  const count = (s: Status) => cases.filter((c) => c.status === s).length;
  const changed = async (msg: string) => {
    setNotice(msg);
    await load();
  };
  // Selection follows the current list: cases that disappeared are dropped, hashes are the latest loaded.
  const picked = cases.filter((c) => selected.has(c.id));
  const allShown = shown.length > 0 && shown.every((c) => selected.has(c.id));
  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    setSelected(next);
  };
  const toggleShown = (on: boolean) => {
    const next = new Set(selected);
    for (const c of shown) if (on) next.add(c.id);
    else next.delete(c.id);
    setSelected(next);
  };

  return (
    <section className="panel test-cases" aria-label="Test cases" data-testid="test-cases">
      <div className="doc-head">
        <h2>Test cases</h2>
        <span className="row-actions">
          {editing === undefined && <button className="small" onClick={() => (setNotice(null), setEditing(null))} data-testid="tc-new">New test case</button>}
          {!importing && <button className="small" onClick={() => (setNotice(null), setImporting(true))} data-testid="tc-import-open">Import from sheet…</button>}
          <button className="ghost small" onClick={() => (setNotice(null), setError(null), void load())} data-testid="tc-refresh">Refresh</button>
        </span>
      </div>
      {editing !== undefined && (
        <TestCaseEditor key={editing ?? 'new'} slug={slug} id={editing} modules={[...new Set(cases.map((c) => c.module))].sort()}
          onClose={() => setEditing(undefined)} onSaved={async (msg) => (setEditing(undefined), await changed(msg))} />
      )}
      {importing && <CaseImportBox slug={slug} onClose={() => setImporting(false)} onDone={async (msg) => (setImporting(false), await changed(msg))} />}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="note ok" role="status" data-testid="tc-notice">{notice}</p>}
      {data && data.problems.length > 0 && (
        <div className="note warn-text" role="alert" data-testid="tc-problems">
          {data.problems.length === 1 ? '1 file cannot be used' : `${data.problems.length} files cannot be used`}:
          <ul>{data.problems.map((p) => <li key={p.file}><span className="mono">{p.file}</span>: {p.error}</li>)}</ul>
        </div>
      )}
      {data && cases.length === 0 && (
        <p className="muted small-text" data-testid="tc-empty">No test cases yet. Create one with “New test case” or import a sheet with “Import from sheet…”.</p>
      )}
      {cases.length > 0 && (
        <>
          <div className="tc-filters">
            {(['all', ...STATUSES] as const).map((s) => (
              <button key={s} className={filter === s ? 'small chip active' : 'small chip'} onClick={() => setFilter(s)} data-testid={`tc-filter-${s}`}>
                {s} ({s === 'all' ? cases.length : count(s)})
              </button>
            ))}
            <input className="tc-search" placeholder="Search id, title, module" value={query} onChange={(e) => setQuery(e.target.value)} data-testid="tc-search" />
          </div>
          {picked.length > 0 && (
            <BulkBar slug={slug} picked={picked} onClear={() => setSelected(new Set())}
              onDone={async (msg, failed) => (setSelected(new Set(failed)), await changed(msg))} />
          )}
          <table className="doc-table tc-table" data-testid="tc-table">
            <thead>
              <tr>
                <th><input type="checkbox" aria-label="Select all shown" checked={allShown} onChange={(e) => toggleShown(e.target.checked)} data-testid="tc-select-shown" /></th>
                <th>Id</th><th>Title</th><th>Module</th><th>Priority</th><th>Platforms</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              {/* Keyed by hash too: a changed file gives a fresh row (no stale error or open confirmation). */}
              {shown.map((c) => <CaseRow key={`${c.id}:${c.hash}`} slug={slug} c={c} onChanged={changed} onEdit={() => (setNotice(null), setEditing(c.id))} editing={editing === c.id} selected={selected.has(c.id)} onSelect={(on) => toggle(c.id, on)} />)}
            </tbody>
          </table>
          {shown.length === 0 && <p className="muted small-text">No test case matches.</p>}
        </>
      )}
    </section>
  );
}

function CaseRow({ slug, c, onChanged, onEdit, editing, selected, onSelect }: {
  slug: string;
  c: Case;
  onChanged: (msg: string) => Promise<void>;
  onEdit: () => void;
  editing: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
}) {
  const [asking, setAsking] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go(a: Action) {
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('testCases.transition', { slug, id: c.id, to: a.to, expectedHash: c.hash, ...(note.trim() ? { note } : {}) });
      if (!r.ok) return setError(r.error);
      setAsking(null);
      setNote('');
      await onChanged(`${c.id} is now ${a.to}.`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <tr className={`tc-${c.status}`} data-testid={`tc-${c.id}`}>
      <td><input type="checkbox" aria-label={`Select ${c.id}`} checked={selected} onChange={(e) => onSelect(e.target.checked)} data-testid={`tc-${c.id}-select`} /></td>
      <td className="mono">{c.id}</td>
      <td>
        {c.title}
        {c.needsHuman && <span className="badge small-text" title="Needs a human step (OTP, captcha…)"> needs human</span>}
        {c.requirementRefs.length > 0 && <span className="muted small-text block">{c.requirementRefs.join(', ')}</span>}
      </td>
      <td>{c.module}</td>
      <td>{c.priority}</td>
      <td className="small-text">{c.platforms.join(', ')}</td>
      <td><span className={`badge ${c.status}`} data-testid={`tc-${c.id}-status`}>{c.status}</span></td>
      <td className="row-end">
        <div className="doc-actions">
          {asking ? (
            <span className="row-actions" data-testid="tc-confirm">
              <input placeholder="Why? (optional)" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} data-testid="tc-note" />
              <button className="small" onClick={() => void go(asking)} disabled={busy} data-testid="tc-yes">{asking.label}</button>
              <button className="ghost small" onClick={() => setAsking(null)} disabled={busy}>Cancel</button>
            </span>
          ) : (
            [
              c.status !== 'retired' && <button key="edit" className="ghost small" onClick={onEdit} disabled={busy || editing} data-testid={`tc-${c.id}-edit`}>Edit</button>,
              ...ACTIONS[c.status].map((a) => (
              <button key={a.to} className="ghost small" onClick={() => (a.ask ? setAsking(a) : void go(a))} disabled={busy} data-testid={`tc-${c.id}-to-${a.to}`}>
                {a.label}
              </button>
              )),
            ]
          )}
        </div>
        {error && <p className="error small-text" role="alert" data-testid={`tc-${c.id}-error`}>{error}</p>}
      </td>
    </tr>
  );
}

// Bulk approve / reject (F2-04c, FR-06 US-TD-02 AC4). Each case is changed on its own (one journaled
// approval per case); cases the action does not apply to are skipped, and failures stay selected.
function BulkBar({ slug, picked, onClear, onDone }: {
  slug: string;
  picked: Case[];
  onClear: () => void;
  onDone: (msg: string, failed: string[]) => Promise<void>;
}) {
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approvable = picked.filter((c) => c.status === 'draft' || c.status === 'stale');
  const retirable = picked.filter((c) => c.status !== 'retired');

  async function run(to: 'approved' | 'retired', list: Case[]) {
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('testCases.bulk', { slug, to, items: list.map((c) => ({ id: c.id, expectedHash: c.hash })), ...(note.trim() ? { note } : {}) });
      if (!r.ok) return setError(r.error);
      const failed = r.results.filter((x) => !x.ok);
      const done = r.results.length - failed.length;
      const skipped = picked.length - list.length;
      const verb = to === 'approved' ? 'approved' : 'rejected (retired)';
      const msg = `${done} ${done === 1 ? 'case' : 'cases'} ${verb}${skipped ? `; ${skipped} skipped (the action does not apply to them)` : ''}${failed.length ? `; ${failed.length} not changed: ${failed.map((f) => `${f.id} (${f.error})`).join(', ')}` : ''}.`;
      setAsking(false);
      setNote('');
      await onDone(msg, failed.map((f) => f.id));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tc-bulk" data-testid="tc-bulk">
      <strong>{picked.length} selected</strong>
      {asking ? (
        <>
          <input placeholder="Why are they rejected? (kept in each case's history)" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} data-testid="tc-bulk-note" />
          <button className="small" onClick={() => void run('retired', retirable)} disabled={busy} data-testid="tc-bulk-reject-yes">Reject {retirable.length}</button>
          <button className="ghost small" onClick={() => setAsking(false)} disabled={busy}>Cancel</button>
        </>
      ) : (
        <>
          <button className="small" onClick={() => void run('approved', approvable)} disabled={busy || approvable.length === 0} data-testid="tc-bulk-approve">
            Approve {approvable.length === picked.length ? 'all' : `${approvable.length} of ${picked.length}`}
          </button>
          <button className="ghost small" onClick={() => setAsking(true)} disabled={busy || retirable.length === 0} title="Rejected cases are retired; their ids are never reused" data-testid="tc-bulk-reject">
            Reject (retire) {retirable.length === picked.length ? 'all' : `${retirable.length} of ${picked.length}`}
          </button>
          <button className="ghost small" onClick={onClear} disabled={busy} data-testid="tc-bulk-clear">Clear selection</button>
        </>
      )}
      {busy && <span className="muted small-text">Working…</span>}
      {error && <p className="error small-text" role="alert" data-testid="tc-bulk-error">{error}</p>}
    </div>
  );
}
