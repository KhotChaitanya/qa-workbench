import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

// Settings (F1-06b, FR-17 AC3): QA identity, run defaults, retention and the production blocklists
// (workbench.yaml). Removing a blocked production entry asks first: it widens what tests may reach.
type Form = IpcResponse<'settings.get'>['form'];
type Prefs = Form['preferences'];
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);
const lines = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean);
const NUMBERS: { key: Exclude<keyof Prefs, 'runMode'>; label: string; hint: string }[] = [
  { key: 'slowMoMs', label: 'Slow motion (ms)', hint: '0–1000; Watch mode only' },
  { key: 'otpTimeoutSec', label: 'OTP timeout (s)', hint: '30–1800' },
  { key: 'workers', label: 'Parallel workers', hint: '1–16; Fast mode' },
  { key: 'retriesFast', label: 'Retries, Fast mode', hint: '0–3' },
  { key: 'retriesWatch', label: 'Retries, Watch mode', hint: '0–3' },
  { key: 'retentionRuns', label: 'Runs kept per project', hint: '5–1000; older traces and videos are removed' },
];

interface Draft {
  name: string;
  code: string;
  runMode: Prefs['runMode'];
  numbers: Record<string, string>;
  domains: string;
  packages: string;
}

const toDraft = (f: Form): Draft => ({
  name: f.qaIdentity.name,
  code: f.qaIdentity.code,
  runMode: f.preferences.runMode,
  numbers: Object.fromEntries(NUMBERS.map((n) => [n.key, String(f.preferences[n.key])])),
  domains: f.blockedDomains.join('\n'),
  packages: f.blockedPackages.join('\n'),
});

function toForm(d: Draft): Form {
  const prefs = { runMode: d.runMode } as Prefs;
  for (const n of NUMBERS) prefs[n.key] = d.numbers[n.key]?.trim() === '' ? Number.NaN : Number(d.numbers[n.key]);
  return { qaIdentity: { name: d.name, code: d.code }, preferences: prefs, blockedDomains: d.domains.split('\n'), blockedPackages: lines(d.packages) };
}

export function WorkbenchPanel() {
  const [saved, setSaved] = useState<{ form: Form; hash: string | null } | null>(null);
  const [d, setD] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemoval, setConfirmRemoval] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);

  const apply = useCallback((x: { form: Form; hash: string | null }) => {
    setSaved(x);
    setD(toDraft(x.form));
    setConflict(false);
  }, []);
  const load = useCallback(() => invoke('settings.get', {}).then(apply, (e: unknown) => setErrors([errText(e)])), [apply]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!d || !saved) return <section className="panel" aria-label="Workbench settings">{errors[0] ? <p className="error">{errors[0]}</p> : <p className="muted">Loading…</p>}</section>;
  const form = toForm(d);
  const dirty = JSON.stringify(form) !== JSON.stringify(saved.form);
  const set = (patch: Partial<Draft>) => {
    setD({ ...d, ...patch });
    setNotice(null);
    setErrors([]);
  };

  async function save(confirmed: boolean) {
    if (!saved) return;
    const notNumbers = NUMBERS.filter((n) => !Number.isInteger(form.preferences[n.key])).map((n) => `${n.label} must be a whole number.`);
    if (notNumbers.length) {
      setErrors(notNumbers);
      return;
    }
    const removed = [
      ...saved.form.blockedDomains.filter((x) => !form.blockedDomains.map((y) => y.trim().toLowerCase()).includes(x)),
      ...saved.form.blockedPackages.filter((x) => !form.blockedPackages.includes(x)),
    ];
    if (removed.length && !confirmed) {
      setConfirmRemoval(removed);
      return;
    }
    setConfirmRemoval(null);
    setSaving(true);
    try {
      const r = await invoke('settings.save', { form, expectedHash: saved.hash });
      if (r.ok) {
        apply({ form: r.form, hash: r.hash });
        setNotice('Saved.');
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
    <section className="panel" aria-label="Workbench settings" data-testid="workbench">
      <h2>QA identity and run defaults</h2>
      <p className="muted small-text">Stored in the data folder (workbench.yaml), so they apply to every project.</p>
      <div className="settings-grid">
        <label className="field">
          <span>Name</span>
          <input value={d.name} onChange={(e) => set({ name: e.target.value })} data-testid="wb-name" />
        </label>
        <label className="field">
          <span>Short code <span className="muted small-text">(2–8 letters or digits; prefixes test data you create)</span></span>
          <input className="mono" value={d.code} onChange={(e) => set({ code: e.target.value })} data-testid="wb-code" />
        </label>
        <label className="field">
          <span>Default run mode</span>
          <select value={d.runMode} onChange={(e) => set({ runMode: e.target.value as Prefs['runMode'] })} data-testid="wb-runMode">
            <option value="watch">Watch (one browser, visible)</option>
            <option value="fast">Fast (parallel, headless)</option>
          </select>
        </label>
        {NUMBERS.map((n) => (
          <label className="field" key={n.key}>
            <span>{n.label} <span className="muted small-text">({n.hint})</span></span>
            <input type="number" value={d.numbers[n.key]} onChange={(e) => set({ numbers: { ...d.numbers, [n.key]: e.target.value } })} data-testid={`wb-${n.key}`} />
          </label>
        ))}
      </div>
      <h3 className="panel-title ai-sub">Production blocklists</h3>
      <p className="muted small-text">Tests and the AI browser can never reach these, in any project. One per line; <span className="mono">*.example.com</span> covers every name below example.com.</p>
      <div className="settings-grid two">
        <label className="field">
          <span>Blocked production domains</span>
          <textarea className="mono" rows={6} value={d.domains} spellCheck={false} onChange={(e) => set({ domains: e.target.value })} data-testid="wb-domains" />
        </label>
        <label className="field">
          <span>Blocked production Android packages</span>
          <textarea className="mono" rows={6} value={d.packages} spellCheck={false} onChange={(e) => set({ packages: e.target.value })} data-testid="wb-packages" />
        </label>
      </div>
      {errors.length > 0 && (
        <div className="error small-text" role="alert" data-testid="wb-errors">
          {errors.map((m) => <p key={m}>{m}</p>)}
          {conflict && <button className="ghost small" onClick={() => void load()} data-testid="wb-reload">Reload</button>}
        </div>
      )}
      {notice && <p className="small-text ok-text" data-testid="wb-notice">{notice}</p>}
      {confirmRemoval ? (
        <div className="row-actions ai-actions" data-testid="wb-confirm">
          <span className="small-text warn-text">Remove {confirmRemoval.join(', ')} from the production blocklist? Tests could then reach it.</span>
          <button className="small" onClick={() => void save(true)} data-testid="wb-confirm-yes">Yes, remove</button>
          <button className="ghost small" onClick={() => setConfirmRemoval(null)}>No</button>
        </div>
      ) : (
        <div className="row-actions ai-actions">
          <button className="small" onClick={() => void save(false)} disabled={!dirty || saving} data-testid="wb-save">{saving ? 'Saving…' : 'Save'}</button>
          {dirty && <button className="ghost small" onClick={() => setD(toDraft(saved.form))}>Undo changes</button>}
        </div>
      )}
    </section>
  );
}
