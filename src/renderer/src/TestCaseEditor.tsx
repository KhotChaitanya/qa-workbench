import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { CaseFieldsDto, IpcResponse } from '../../shared/ipc';

// Test-case editor (F2-04b, FRS FR-06 US-TD-02 AC2-AC3, §3.6). New cases get their id from the app.
// A save quotes the hash the editor loaded; if the file changed meanwhile nothing is saved (conflict).
// Saving an approved, automated or stale case returns it to draft: it must be approved again.
type Loaded = Extract<IpcResponse<'testCases.get'>, { ok: true }>;
type Step = { action: string; expected: string };
interface Form {
  title: string;
  module: string;
  platforms: ('web' | 'android')[];
  role: string;
  priority: CaseFieldsDto['priority'];
  needsHuman: boolean;
  preconditions: string;
  testData: string;
  steps: Step[];
  tags: string;
  requirementRefs: string;
  releaseRefs: string;
  bugRefs: string;
}

const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);

function toForm(f: CaseFieldsDto): Form {
  return {
    title: f.title,
    module: f.module,
    platforms: f.platforms,
    role: f.role ?? '',
    priority: f.priority,
    needsHuman: f.needsHuman,
    preconditions: f.preconditions.join('\n'),
    testData: f.testData.join('\n'),
    steps: f.steps.map((s) => ({ ...s })),
    tags: f.tags.join(', '),
    requirementRefs: f.requirementRefs.join(', '),
    releaseRefs: f.releaseRefs.join(', '),
    bugRefs: f.bugRefs.join(', '),
  };
}

function toFields(f: Form): CaseFieldsDto {
  return {
    title: f.title.trim(),
    module: f.module.trim(),
    platforms: f.platforms,
    ...(f.role ? { role: f.role } : {}),
    priority: f.priority,
    needsHuman: f.needsHuman,
    preconditions: lines(f.preconditions),
    testData: lines(f.testData),
    steps: f.steps.map((s) => ({ action: s.action.trim(), expected: s.expected.trim() })).filter((s) => s.action || s.expected),
    tags: list(f.tags),
    requirementRefs: list(f.requirementRefs),
    releaseRefs: list(f.releaseRefs),
    bugRefs: list(f.bugRefs),
  };
}

export function TestCaseEditor({ slug, id, modules, onClose, onSaved }: {
  slug: string;
  /** null: a new case. */
  id: string | null;
  modules: string[];
  onClose: () => void;
  onSaved: (msg: string) => Promise<void>;
}) {
  const [project, setProject] = useState<{ platforms: ('web' | 'android')[]; roles: string[] } | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [initial, setInitial] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  // The project's platforms and web roles: a case may use only these (checked again in main).
  useEffect(() => {
    invoke('project.get', { slug }).then(
      ({ app }) => {
        const platforms = (Array.isArray(app.platforms) ? app.platforms : []).filter((p): p is 'web' | 'android' => p === 'web' || p === 'android');
        const web = app.web as { roles?: unknown } | undefined;
        setProject({ platforms, roles: Array.isArray(web?.roles) ? web.roles.filter((r): r is string => typeof r === 'string') : [] });
        // A new case starts from the project's first platform.
        if (id === null) {
          const f: Form = { title: '', module: '', platforms: platforms.slice(0, 1), role: '', priority: 'P2', needsHuman: false, preconditions: '', testData: '', steps: [{ action: '', expected: '' }], tags: '', requirementRefs: '', releaseRefs: '', bugRefs: '' };
          setForm(f);
          setInitial(JSON.stringify(toFields(f)));
        }
      },
      (e: unknown) => setError(errText(e)),
    );
  }, [slug, id]);

  const fetchCase = useCallback(
    () =>
      id === null
        ? Promise.resolve()
        : invoke('testCases.get', { slug, id }).then(
            (r) => {
              if (!r.ok) return setError(r.error);
              const f = toForm(r.fields);
              setLoaded(r);
              setForm(f);
              setInitial(JSON.stringify(toFields(f)));
              setConflict(false);
              setError(null);
            },
            (e: unknown) => setError(errText(e)),
          ),
    [slug, id],
  );
  useEffect(() => void fetchCase(), [fetchCase]);

  if (!form || !project) {
    return (
      <div className="tc-editor" data-testid="tc-editor">
        {error ? <p className="error" role="alert" data-testid="tc-ed-error">{error}</p> : <p className="muted small-text">Loading…</p>}
        <div className="actions"><button className="ghost small" onClick={onClose}>Close</button></div>
      </div>
    );
  }

  const fields = toFields(form);
  const dirty = JSON.stringify(fields) !== initial;
  const missing = [
    !fields.title && 'a title',
    !fields.module && 'a module',
    fields.platforms.length === 0 && 'a platform',
    (fields.steps.length === 0 || fields.steps.some((s) => !s.action)) && 'an action for every step',
  ].filter(Boolean) as string[];
  const reopens = loaded && loaded.status !== 'draft';
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm({ ...form, [k]: v });
  const setStep = (i: number, s: Partial<Step>) => set('steps', form.steps.map((x, j) => (j === i ? { ...x, ...s } : x)));
  const moveStep = (i: number, d: -1 | 1) => {
    const s = [...form.steps];
    [s[i], s[i + d]] = [s[i + d]!, s[i]!];
    set('steps', s);
  };

  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (id === null) {
        const r = await invoke('testCases.create', { slug, fields });
        if (!r.ok) return setError(r.error);
        await onSaved(`Created ${r.id} as a draft.`);
      } else {
        const r = await invoke('testCases.update', { slug, id, expectedHash: loaded!.hash, fields });
        if (!r.ok) {
          setConflict(r.conflict);
          return setError(r.error);
        }
        await onSaved(`Saved ${id}${reopens ? ' — it is a draft again and must be approved' : ''}.`);
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const text = (k: 'title' | 'module' | 'tags' | 'requirementRefs' | 'releaseRefs' | 'bugRefs', label: string, hint?: string, max = 300) => (
    <label className="field">
      <span className="label">{label}{hint && <span className="hint"> {hint}</span>}</span>
      <input value={form[k]} maxLength={k === 'title' || k === 'module' ? max : 5000} onChange={(e) => set(k, e.target.value)} list={k === 'module' ? 'tc-modules' : undefined} data-testid={`tc-ed-${k}`} />
    </label>
  );

  return (
    <div className="tc-editor" data-testid="tc-editor">
      <div className="doc-head">
        <h3>{id === null ? 'New test case' : <>Edit <span className="mono">{id}</span> <span className={`badge ${loaded?.status}`}>{loaded?.status}</span></>}</h3>
      </div>
      {id === null && <p className="muted small-text">The id is given when you save: TC-&lt;project&gt;-&lt;module&gt;-&lt;number&gt;. New cases start as drafts.</p>}
      {reopens && <p className="note warn-text small-text" data-testid="tc-ed-reopens">Saving changes returns this {loaded.status} case to draft. It must be approved again{loaded.status === 'automated' ? '; its script stays linked' : ''}.</p>}
      <div className="form-grid">
        {text('title', 'Title', undefined, 300)}
        {text('module', 'Module', 'e.g. Login, Payments', 200)}
        <datalist id="tc-modules">{modules.map((m) => <option key={m} value={m} />)}</datalist>
        <label className="field"><span className="label">Priority</span>
          <select value={form.priority} onChange={(e) => set('priority', e.target.value as Form['priority'])} data-testid="tc-ed-priority">
            {(['P1', 'P2', 'P3', 'P4'] as const).map((p) => <option key={p} value={p}>{p}{p === 'P1' ? ' (highest)' : ''}</option>)}
          </select></label>
        <fieldset className="field"><span className="label">Platforms</span>
          <span className="row-actions">
            {project.platforms.map((p) => (
              <label key={p} className="inline-check">
                <input type="checkbox" checked={form.platforms.includes(p)} onChange={(e) => set('platforms', e.target.checked ? [...form.platforms, p] : form.platforms.filter((x) => x !== p))} data-testid={`tc-ed-platform-${p}`} /> {p}
              </label>
            ))}
          </span></fieldset>
        <label className="field"><span className="label">Role <span className="hint">account role the case runs as</span></span>
          <select value={form.role} onChange={(e) => set('role', e.target.value)} data-testid="tc-ed-role">
            <option value="">— any —</option>
            {project.roles.map((r) => <option key={r} value={r}>{r}</option>)}
            {form.role && !project.roles.includes(form.role) && <option value={form.role}>{form.role} (not a project role)</option>}
          </select></label>
        <fieldset className="field"><span className="label">Human step</span>
          <label className="inline-check"><input type="checkbox" checked={form.needsHuman} onChange={(e) => set('needsHuman', e.target.checked)} data-testid="tc-ed-needsHuman" /> needs OTP, captcha or similar</label>
        </fieldset>
      </div>
      <div className="form-grid">
        <label className="field"><span className="label">Preconditions <span className="hint">one per line</span></span>
          <textarea rows={3} value={form.preconditions} onChange={(e) => set('preconditions', e.target.value)} data-testid="tc-ed-preconditions" /></label>
        <label className="field"><span className="label">Test data needs <span className="hint">one per line</span></span>
          <textarea rows={3} value={form.testData} onChange={(e) => set('testData', e.target.value)} data-testid="tc-ed-testData" /></label>
      </div>
      <div className="tc-steps" data-testid="tc-ed-steps">
        <span className="label">Steps</span>
        {form.steps.map((s, i) => (
          <div key={i} className="tc-step" data-testid={`tc-ed-step-${i}`}>
            <span className="mono muted">{i + 1}.</span>
            <textarea rows={2} placeholder="Action" value={s.action} maxLength={2000} onChange={(e) => setStep(i, { action: e.target.value })} data-testid={`tc-ed-step-${i}-action`} />
            <textarea rows={2} placeholder="Expected result" value={s.expected} maxLength={2000} onChange={(e) => setStep(i, { expected: e.target.value })} data-testid={`tc-ed-step-${i}-expected`} />
            <span className="tc-step-tools">
              <button className="ghost small" title="Move up" onClick={() => moveStep(i, -1)} disabled={i === 0}>↑</button>
              <button className="ghost small" title="Move down" onClick={() => moveStep(i, 1)} disabled={i === form.steps.length - 1}>↓</button>
              <button className="ghost small" title="Remove step" onClick={() => set('steps', form.steps.filter((_, j) => j !== i))} disabled={form.steps.length === 1} data-testid={`tc-ed-step-${i}-remove`}>✕</button>
            </span>
          </div>
        ))}
        <button className="ghost small" onClick={() => set('steps', [...form.steps, { action: '', expected: '' }])} disabled={form.steps.length >= 200} data-testid="tc-ed-add-step">Add step</button>
      </div>
      <div className="form-grid">
        {text('tags', 'Tags', 'comma-separated')}
        {text('requirementRefs', 'Requirement ids', 'comma-separated, e.g. FR-3')}
        {text('releaseRefs', 'Release ids', 'comma-separated')}
        {text('bugRefs', 'Bug ids', 'comma-separated, e.g. PROJ-12')}
      </div>
      {loaded && loaded.history.length > 0 && (
        <>
          <button className="link small-text" onClick={() => setShowHistory((v) => !v)} data-testid="tc-ed-history-toggle">{showHistory ? 'hide history' : `history (${loaded.history.length})`}</button>
          {showHistory && (
            <ul className="tc-history small-text" data-testid="tc-ed-history">
              {loaded.history.map((h, i) => <li key={i}><span className="muted">{new Date(h.at).toLocaleString()} · {h.by}:</span> {h.change}</li>)}
            </ul>
          )}
        </>
      )}
      {missing.length > 0 && dirty && <p className="muted small-text" data-testid="tc-ed-missing">Still needed: {missing.join(', ')}.</p>}
      {error && <p className="error small-text" role="alert" data-testid="tc-ed-error">{error}</p>}
      <div className="actions">
        <button className="primary small" onClick={() => void save()} disabled={busy || !dirty || missing.length > 0} data-testid="tc-ed-save">{busy ? 'Saving…' : id === null ? 'Create draft' : 'Save'}</button>
        {conflict && <button className="small" onClick={() => void fetchCase()} disabled={busy} data-testid="tc-ed-reload">Reload (discard my edits)</button>}
        <button className="ghost small" onClick={onClose} disabled={busy} data-testid="tc-ed-close">{dirty ? 'Discard changes' : 'Close'}</button>
      </div>
    </div>
  );
}
