import { useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

// Import of a mapped test-case sheet (F2-05a, FRS FR-06 US-TD-02 AC1). The QA picks an uploaded sheet
// and a tab whose columns are mapped (Config tab, Documents and sheets, "Columns…"), previews what each
// row would do, then imports. New rows become draft cases; rows naming an existing case update it
// (back to draft). The main process re-checks the plan before writing.
type Sheet = { id: string; title: string; status: string };
type Tab = { name: string; mapped: boolean };
type Plan = Extract<IpcResponse<'testCases.importPreview'>, { ok: true }>;
type Platform = 'web' | 'android';
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);
const ACTION_LABEL = { create: 'new', update: 'update', unchanged: 'no change', error: 'skipped' } as const;

export function CaseImportBox({ slug, onClose, onDone }: { slug: string; onClose: () => void; onDone: (msg: string) => Promise<void> }) {
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [platformsOf, setPlatformsOf] = useState<Platform[]>([]);
  const [sheetId, setSheetId] = useState('');
  const [tabs, setTabs] = useState<Tab[] | null>(null);
  const [tab, setTab] = useState('');
  const [platforms, setPlatforms] = useState<Platform[]>([]);
  const [module, setModule] = useState('General');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    invoke('docs.list', { slug }).then(
      (r) => {
        const m = r['test-case-sheet'];
        if (m?.error) setError(`The test-case sheet manifest cannot be used: ${m.error}`);
        setSheets((m?.entries ?? []).map((e) => ({ id: e.id, title: e.title, status: e.status })));
      },
      (e: unknown) => setError(errText(e)),
    );
    invoke('project.get', { slug }).then(
      ({ app }) => {
        const p = (Array.isArray(app.platforms) ? app.platforms : []).filter((x): x is Platform => x === 'web' || x === 'android');
        setPlatformsOf(p);
        setPlatforms(p.slice(0, 1));
      },
      (e: unknown) => setError(errText(e)),
    );
  }, [slug]);

  function pickSheet(id: string) {
    setSheetId(id);
    setTabs(null);
    setTab('');
    setPlan(null);
    setError(null);
    if (!id) return;
    invoke('sheets.inspect', { slug, docType: 'test-case-sheet', id }).then(
      (r) => {
        if (!r.ok) return setError(r.error);
        const list = r.tabs.map((t) => ({ name: t.name, mapped: t.saved !== null && t.missing.length === 0 }));
        setTabs(list);
        setTab(list.find((t) => t.mapped)?.name ?? list[0]?.name ?? '');
      },
      (e: unknown) => setError(errText(e)),
    );
  }

  const request = () => ({ slug, sheetId, tab, platforms, defaultModule: module.trim() });
  const unmapped = tabs?.find((t) => t.name === tab && !t.mapped);
  const ready = sheetId !== '' && tab !== '' && !unmapped && platforms.length > 0 && module.trim() !== '';

  async function preview() {
    setBusy(true);
    setError(null);
    setPlan(null);
    try {
      const r = await invoke('testCases.importPreview', request());
      if (!r.ok) return setError(r.error);
      setPlan(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('testCases.importApply', { ...request(), planHash: plan.planHash });
      if (!r.ok) return setError(r.error);
      const n = (a: string) => r.results.filter((x) => x.ok && x.action === a).length;
      const failed = r.results.filter((x) => !x.ok);
      const parts = [`${n('created')} created`, `${n('updated')} updated`, `${n('unchanged')} unchanged`];
      if (plan.counts.error) parts.push(`${plan.counts.error} row(s) skipped`);
      if (failed.length) parts.push(`${failed.length} failed (${failed.map((x) => `row ${x.row}: ${x.error ?? ''}`).join('; ')})`);
      await onDone(`Import from "${tab}": ${parts.join(', ')}.`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const changes = plan ? plan.counts.create + plan.counts.update : 0;

  return (
    <div className="tc-import" data-testid="tc-import">
      <h3>Import from a sheet</h3>
      {sheets && sheets.length === 0 && <p className="muted small-text">No test-case sheet uploaded yet. Upload one on the Config tab (Documents and sheets) and map its columns.</p>}
      {sheets && sheets.length > 0 && (
        <div className="tc-import-form">
          <label>
            Sheet
            <select value={sheetId} onChange={(e) => pickSheet(e.target.value)} data-testid="imp-sheet">
              <option value="">Choose…</option>
              {sheets.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title} ({s.id}){s.status === 'superseded' ? ' (superseded)' : ''}
                </option>
              ))}
            </select>
          </label>
          {tabs && (
            <label>
              Tab
              <select value={tab} onChange={(e) => (setTab(e.target.value), setPlan(null))} data-testid="imp-tab">
                {tabs.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name}
                    {t.mapped ? '' : ' (columns not mapped)'}
                  </option>
                ))}
              </select>
            </label>
          )}
          <fieldset className="tc-platforms">
            <legend>Platforms of new cases</legend>
            {platformsOf.map((p) => (
              <label key={p} className="inline">
                <input type="checkbox" checked={platforms.includes(p)} onChange={(e) => (setPlan(null), setPlatforms(e.target.checked ? [...platforms, p] : platforms.filter((x) => x !== p)))} data-testid={`imp-platform-${p}`} /> {p}
              </label>
            ))}
          </fieldset>
          <label>
            Module when the row has none
            <input value={module} maxLength={200} onChange={(e) => (setPlan(null), setModule(e.target.value))} data-testid="imp-module" />
          </label>
        </div>
      )}
      {unmapped && <p className="note warn-text small-text">Map the columns of “{unmapped.name}” first: Config tab, Documents and sheets, “Columns…” on this sheet.</p>}
      {error && <p className="error" role="alert" data-testid="imp-error">{error}</p>}
      {plan && (
        <>
          <p className="small-text" data-testid="imp-counts">
            Header in row {plan.headerRow + 1}. {plan.counts.create} new, {plan.counts.update} to update (back to draft), {plan.counts.unchanged} unchanged, {plan.counts.error} skipped.
          </p>
          <div className="tc-import-rows">
            <table className="doc-table" data-testid="imp-rows">
              <thead>
                <tr><th>Row</th><th>Result</th><th>Case</th><th>Title</th><th>Details</th></tr>
              </thead>
              <tbody>
                {plan.rows.map((r) => (
                  <tr key={r.row} className={r.action === 'error' ? 'imp-error' : undefined}>
                    <td>{r.row}</td>
                    <td><span className={`badge imp-${r.action}`}>{ACTION_LABEL[r.action]}</span></td>
                    <td className="mono">{r.id ?? (r.action === 'create' ? 'new id' : '')}</td>
                    <td>{r.title}</td>
                    <td className="small-text">
                      {r.error && <span className="error-text">{r.error}</span>}
                      {r.changes.length > 0 && <span>Changes: {r.changes.join(', ')}</span>}
                      {r.warning && <span className="warn-text"> {r.warning}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="row-actions">
        <button className="small" disabled={!ready || busy} onClick={() => void preview()} data-testid="imp-preview">{plan ? 'Preview again' : 'Preview'}</button>
        {plan && <button className="small" disabled={busy || changes === 0} onClick={() => void apply()} data-testid="imp-apply">Import {changes} case{changes === 1 ? '' : 's'}</button>}
        <button className="ghost small" disabled={busy} onClick={onClose} data-testid="imp-close">Close</button>
      </div>
    </div>
  );
}
