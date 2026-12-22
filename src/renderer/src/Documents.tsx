import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { invoke } from './api';
import type { DocTypeDto, IpcResponse, ManifestEntryDto } from '../../shared/ipc';
import { ColumnMapper, type SheetDocType } from './ColumnMapper';

// Config tab, documents and sheets of the selected project (FR-02 US-DI-01, PRD F-01).
const TYPES: { id: DocTypeDto; label: string; formats: string }[] = [
  { id: 'prd', label: 'PRD', formats: '.pdf .docx .md .txt' },
  { id: 'frs', label: 'FRS', formats: '.pdf .docx .md .txt' },
  { id: 'test-case-sheet', label: 'Test-case sheets', formats: '.xlsx .csv' },
  { id: 'bug-sheet', label: 'Bug sheets', formats: '.xlsx .csv' },
];

type Lists = IpcResponse<'docs.list'>;
const sameModule = (a: string | undefined, b: string) => (a ?? '').toLowerCase() === b.trim().toLowerCase();
const fileName = (e: ManifestEntryDto) => e.files[0]?.split('/').pop() ?? '';
const isSheet = (t: DocTypeDto): t is SheetDocType => t === 'test-case-sheet' || t === 'bug-sheet';
type MapTarget = { docType: SheetDocType; id: string; title: string };

export function DocumentsPanel({ slug }: { slug: string }) {
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<DocTypeDto | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mapping, setMapping] = useState<MapTarget | null>(null);

  const refresh = useCallback(async () => {
    try {
      setLists(await invoke('docs.list', { slug }));
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }, [slug]);
  // A project switch remounts this panel (key={slug}), so state never leaks between projects.
  useEffect(() => {
    invoke('docs.list', { slug }).then(setLists, (e: unknown) => setError(String(e instanceof Error ? e.message : e)));
  }, [slug]);

  // AC1: after a sheet upload the mapping opens, unless its header already has a saved mapping (AC2).
  async function afterSheetUpload(docType: SheetDocType, entry: ManifestEntryDto, msg: string) {
    const r = await invoke('sheets.inspect', { slug, docType, id: entry.id });
    if (r.ok && r.tabs.some((t) => t.saved)) setNotice(`${msg} Its columns match a saved mapping.`);
    else setMapping({ docType, id: entry.id, title: entry.title });
  }

  return (
    <section className="panel documents" aria-label="Documents" data-testid="documents">
      <h2>Documents and sheets</h2>
      <p className="muted small-text">Knowledge and Test Design use the <strong>current</strong> document of each module.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="note ok" role="status" data-testid="doc-notice">{notice}</p>}
      {mapping && (
        <ColumnMapper
          key={`${mapping.docType}/${mapping.id}`}
          slug={slug}
          {...mapping}
          onClose={() => setMapping(null)}
          onSaved={async (msg) => {
            setNotice(msg);
            setMapping(null);
            await refresh();
          }}
        />
      )}
      {lists &&
        TYPES.map((t) => (
          <DocType
            key={t.id}
            slug={slug}
            type={t}
            list={lists[t.id]}
            open={open === t.id}
            onOpen={(v) => {
              setNotice(null);
              setOpen(v ? t.id : null);
            }}
            onMap={(e) => {
              setNotice(null);
              if (isSheet(t.id)) setMapping({ docType: t.id, id: e.id, title: e.title });
            }}
            onChanged={async (msg, entry) => {
              setNotice(msg);
              setOpen(null);
              setMapping(null);
              await refresh();
              if (entry && isSheet(t.id)) await afterSheetUpload(t.id, entry, msg);
            }}
          />
        ))}
    </section>
  );
}

function DocType({ slug, type, list, open, onOpen, onMap, onChanged }: {
  slug: string;
  type: (typeof TYPES)[number];
  list: Lists[DocTypeDto];
  open: boolean;
  onOpen: (v: boolean) => void;
  onMap: (e: ManifestEntryDto) => void;
  onChanged: (msg: string, entry?: ManifestEntryDto) => Promise<void>;
}) {
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const entries = [...list.entries].reverse(); // newest first

  async function makeCurrent(id: string) {
    setError(null);
    const r = await invoke('docs.setCurrent', { slug, docType: type.id, id });
    setConfirm(null);
    if (!r.ok) setError(r.error);
    else await onChanged(`${id} is now current${r.superseded.length ? `; ${r.superseded.join(', ')} superseded` : ''}.`);
  }

  return (
    <div className="doc-type" data-testid={`doc-${type.id}`}>
      <div className="doc-head">
        <h3 className="panel-title">{type.label} <span className="muted">{type.formats}</span></h3>
        {!open && !list.error && <button className="ghost small" onClick={() => onOpen(true)} data-testid={`doc-upload-${type.id}`}>Upload…</button>}
      </div>
      {list.error && <p className="error" role="alert">{list.error}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {open && <UploadForm slug={slug} type={type} entries={list.entries} onCancel={() => onOpen(false)} onDone={onChanged} />}
      {entries.length === 0 ? (
        !open && <p className="muted small-text">None uploaded.</p>
      ) : (
        <table className="doc-table">
          <thead>
            <tr><th>Title</th><th>Module</th><th>Version</th><th>Date</th><th>Status</th><th /></tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id} className={e.status}>
                <td><span title={e.id}>{e.title}</span><span className="muted mono file">{fileName(e)}</span></td>
                <td>{e.module ?? <span className="muted">—</span>}</td>
                <td>{e.version ?? <span className="muted">—</span>}</td>
                <td className="mono">{e.date}</td>
                <td><span className={`badge ${e.status}`}>{e.status}</span></td>
                <td className="row-end">
                  <div className="doc-actions">
                    {e.status === 'superseded' &&
                      (confirm === e.id ? (
                        <span className="row-actions">
                          <span className="muted small-text">Replace the current one{e.module ? ` for ${e.module}` : ''}?</span>
                          <button className="small" onClick={() => void makeCurrent(e.id)}>Yes</button>
                          <button className="ghost small" onClick={() => setConfirm(null)}>No</button>
                        </span>
                      ) : (
                        <button className="ghost small" onClick={() => setConfirm(e.id)}>Make current</button>
                      ))}
                    {isSheet(type.id) && confirm !== e.id && (
                      <button className="ghost small" onClick={() => onMap(e)} data-testid={`map-open-${e.id}`}>Columns…</button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function UploadForm({ slug, type, entries, onCancel, onDone }: {
  slug: string;
  type: (typeof TYPES)[number];
  entries: ManifestEntryDto[];
  onCancel: () => void;
  onDone: (msg: string, entry?: ManifestEntryDto) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [module, setModule] = useState('');
  const [version, setVersion] = useState('');
  const [date, setDate] = useState(today());
  const [makeCurrent, setMakeCurrent] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // FR-02 AC3: the QA is told which current document this one replaces before uploading.
  const replaces = entries.filter((e) => e.status === 'current' && sameModule(e.module, module));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const opt = (s: string) => (s.trim() ? s.trim() : undefined);
      const r = await invoke('docs.pickAndUpload', { slug, docType: type.id, title: opt(title), module: opt(module), version: opt(version), date, makeCurrent });
      if (r.cancelled) return;
      if ('error' in r) setError(r.error);
      else await onDone(`Uploaded ${r.entry.title} as ${r.entry.id}${r.superseded.length ? `; ${r.superseded.join(', ')} superseded` : ''}.`, r.entry);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="upload-form" onSubmit={submit} data-testid={`doc-form-${type.id}`}>
      <div className="form-grid">
        <label className="field"><span className="label">Title <span className="hint">default: file name</span></span>
          <input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} data-testid="doc-title" /></label>
        <label className="field"><span className="label">Module</span>
          <input value={module} maxLength={200} onChange={(e) => setModule(e.target.value)} placeholder="Checkout" data-testid="doc-module" /></label>
        <label className="field"><span className="label">Version</span>
          <input value={version} maxLength={200} onChange={(e) => setVersion(e.target.value)} placeholder="2.3" data-testid="doc-version" /></label>
        <label className="field"><span className="label">Date</span>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></label>
      </div>
      <div className="checks">
        <label>
          <input type="checkbox" checked={makeCurrent} onChange={(e) => setMakeCurrent(e.target.checked)} data-testid="doc-current" /> Make this the current {type.label}
          {module.trim() ? ` for ${module.trim()}` : ''}
        </label>
      </div>
      {makeCurrent && replaces.length > 0 && (
        <p className="note warn-text" data-testid="doc-replaces">
          This replaces {replaces.map((r) => `"${r.title}" (${r.id})`).join(', ')}, which will be marked superseded.
        </p>
      )}
      {error && <p className="error" role="alert" data-testid="doc-error">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !date} data-testid="doc-choose">{busy ? 'Uploading…' : 'Choose file…'}</button>
        <button type="button" className="ghost" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}
