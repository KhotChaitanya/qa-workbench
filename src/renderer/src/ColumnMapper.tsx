import { useEffect, useMemo, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';
import { headerCells, missingRequired, SHEET_FIELDS, suggestMapping } from '../../shared/sheetFields';

// Column mapping of an uploaded sheet (FR-02 US-DI-02): pick the tab and its header row, map each
// canonical field to a column, see which required fields are still missing (AC3), and save. The saved
// mapping is reused for any later sheet with the same header (AC2).
type Inspect = Extract<IpcResponse<'sheets.inspect'>, { ok: true }>;
type TabView = Inspect['tabs'][number];
export type SheetDocType = 'test-case-sheet' | 'bug-sheet';

const HEADER_CHOICES = 10;

function initial(t: TabView) {
  return { headerRow: t.headerRow, columns: { ...(t.saved ?? t.suggested) } };
}

export function ColumnMapper({ slug, docType, id, title, onClose, onSaved }: {
  slug: string;
  docType: SheetDocType;
  id: string;
  title: string;
  onClose: () => void;
  onSaved: (msg: string) => Promise<void>;
}) {
  const [data, setData] = useState<Inspect | null>(null);
  const [tab, setTab] = useState(0);
  const [headerRow, setHeaderRow] = useState(0);
  const [columns, setColumns] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke('sheets.inspect', { slug, docType, id }).then(
      (r) => {
        if (!r.ok) return setError(r.error);
        // Start on the tab whose header is already known, else the first visible tab.
        const known = r.tabs.findIndex((x) => x.saved);
        const start = known >= 0 ? known : Math.max(0, r.tabs.findIndex((x) => !x.hidden));
        const first = r.tabs[start];
        setData(r);
        setTab(start);
        if (first) {
          const s = initial(first);
          setHeaderRow(s.headerRow);
          setColumns(s.columns);
        }
      },
      (e: unknown) => setError(String(e instanceof Error ? e.message : e)),
    );
  }, [slug, docType, id]);

  const t = data?.tabs[tab];
  const headers = useMemo(() => headerCells(t?.rows[headerRow] ?? []), [t, headerRow]);
  const fields = data ? SHEET_FIELDS[data.kind] : [];
  const missing = data ? missingRequired(data.kind, columns, headers) : [];
  const label = (name: string) => fields.find((f) => f.name === name)?.label ?? name;

  function chooseTab(i: number) {
    const next = data?.tabs[i];
    if (!next) return;
    setTab(i);
    const s = initial(next);
    setHeaderRow(s.headerRow);
    setColumns(s.columns);
  }

  function chooseRow(r: number) {
    if (!t || !data) return;
    setHeaderRow(r);
    // The row the service matched keeps its saved mapping; any other row gets a fresh suggestion.
    setColumns(r === t.headerRow ? { ...(t.saved ?? t.suggested) } : suggestMapping(data.kind, headerCells(t.rows[r] ?? [])));
  }

  function choose(field: string, header: string) {
    setColumns((c) => {
      const next: Record<string, string> = {};
      // A column maps to one field: picking it here clears it from the field that had it.
      for (const [f, h] of Object.entries(c)) if (h !== header || header === '') next[f] = h;
      if (header) next[field] = header;
      else delete next[field];
      return next;
    });
  }

  async function save() {
    if (!t) return;
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('sheets.saveMapping', { slug, docType, id, tab: t.name, headerRow, columns });
      if (!r.ok) return setError(r.error);
      await onSaved(
        r.missing.length
          ? `Column mapping saved for "${t.name}". Still missing before import: ${r.missing.map(label).join(', ')}.`
          : `Column mapping saved for "${t.name}". Sheets with this header will be recognised.`,
      );
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }

  const width = Math.max(1, headers.length, ...(t?.rows.slice(0, 12).map((r) => r.length) ?? [1]));

  return (
    <section className="mapper" aria-label="Column mapping" data-testid="mapper">
      <div className="doc-head">
        <h3 className="panel-title">Columns of <span title={id}>{title}</span></h3>
        <button className="ghost small" onClick={onClose} disabled={busy} data-testid="mapper-close">Close</button>
      </div>
      {error && <p className="error" role="alert" data-testid="mapper-error">{error}</p>}
      {!data && !error && <p className="muted small-text">Reading the sheet…</p>}
      {data && t && (
        <>
          <div className="form-grid">
            {data.tabs.length > 1 && (
              <label className="field"><span className="label">Tab</span>
                <select value={tab} onChange={(e) => chooseTab(Number(e.target.value))} data-testid="mapper-tab">
                  {data.tabs.map((x, i) => (
                    <option key={x.name} value={i}>{x.name}{x.hidden ? ' (hidden)' : ''}{x.saved ? ' — known header' : ''}</option>
                  ))}
                </select></label>
            )}
            <label className="field"><span className="label">Header row</span>
              <select value={headerRow} onChange={(e) => chooseRow(Number(e.target.value))} data-testid="mapper-row">
                {Array.from({ length: Math.min(HEADER_CHOICES, Math.max(t.rows.length, 1)) }, (_v, r) => (
                  <option key={r} value={r}>
                    Row {r + 1}: {headerCells(t.rows[r] ?? []).filter(Boolean).slice(0, 3).join(', ').slice(0, 60) || '(empty)'}
                    {t.knownRows.includes(r) ? ' — saved mapping' : ''}
                  </option>
                ))}
              </select></label>
          </div>
          <p className="muted small-text" data-testid="mapper-status">
            {t.saved && headerRow === t.headerRow
              ? 'This header has a saved mapping; it was used for this sheet.'
              : 'No saved mapping for this header yet; the columns below are a suggestion.'}
          </p>

          <div className="mapper-grid" data-testid="mapper-fields">
            {fields.map((f) => (
              <label key={f.name} className="field">
                <span className="label">{f.label}{f.required && <span className="req" title="Required before import"> *</span>}</span>
                <select value={columns[f.name] ?? ''} onChange={(e) => choose(f.name, e.target.value)} data-testid={`map-${f.name}`}
                  className={f.required && missing.includes(f.name) ? 'invalid' : undefined}>
                  <option value="">— not mapped —</option>
                  {headers.map((h, i) => (h ? <option key={`${i}-${h}`} value={h}>{h}</option> : null))}
                </select>
              </label>
            ))}
          </div>
          {missing.length > 0 ? (
            <p className="note warn-text" data-testid="mapper-missing">Required before import: {missing.map(label).join(', ')}.</p>
          ) : (
            <p className="note ok small-text" data-testid="mapper-missing">All required fields are mapped.</p>
          )}

          <div className="sheet-preview">
            <table className="preview-table" data-testid="mapper-preview">
              <tbody>
                {t.rows.slice(0, 12).map((row, r) => (
                  <tr key={r} className={r === headerRow ? 'header' : r < headerRow ? 'above' : undefined}>
                    <th className="mono">{r + 1}</th>
                    {Array.from({ length: width }, (_v, c) => <td key={c}>{row[c] ?? ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small-text">First {Math.min(12, t.rows.length)} rows shown. Rows above the header are ignored on import.</p>

          <div className="actions">
            <button className="primary" onClick={() => void save()} disabled={busy || Object.keys(columns).length === 0} data-testid="mapper-save">
              {busy ? 'Saving…' : 'Save mapping'}
            </button>
            <button className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          </div>
        </>
      )}
    </section>
  );
}
