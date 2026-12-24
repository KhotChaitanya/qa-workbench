import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

// Config tab, test accounts of the selected project (F1-07, FRS FR-13 AC2/AC4/AC5).
// Manual accounts are entered here as active. Passwords are write-only: the page sends them to the main
// process and only ever gets back whether one is stored and readable.
type List = IpcResponse<'accounts.list'>;
type Account = List['accounts'][number];
type Result = IpcResponse<'accounts.add'>;
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);
const PASSWORD_TEXT: Record<Account['password'], string> = { ok: 'stored', missing: 'not on this computer', unreadable: 'cannot be used', none: '—' };

export function AccountsPanel({ slug }: { slug: string }) {
  const [list, setList] = useState<List | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [showRetired, setShowRetired] = useState(false);

  const load = useCallback(async () => {
    try {
      setList(await invoke('accounts.list', { slug }));
      setErrors([]);
      setConflict(false);
    } catch (e) {
      setErrors([errText(e)]);
    }
  }, [slug]);
  // A project switch remounts this panel (key={slug}).
  useEffect(() => {
    invoke('accounts.list', { slug }).then(setList, (e: unknown) => setErrors([errText(e)]));
  }, [slug]);

  /** Applies a change result; returns true when it was saved. */
  const apply = useCallback((r: Result, msg: string): boolean => {
    if (r.ok) {
      setList(r.list);
      setErrors([]);
      setConflict(false);
      setNotice(msg);
      return true;
    }
    setErrors(r.errors);
    setConflict(r.conflict);
    setNotice(null);
    return false;
  }, []);

  const accounts = list?.accounts ?? [];
  const retired = accounts.filter((a) => a.status === 'retired' || a.status === 'rejected');
  const shown = showRetired ? accounts : accounts.filter((a) => !retired.includes(a));
  const needPassword = accounts.filter((a) => (a.status === 'active' || a.status === 'created') && a.password !== 'ok');

  return (
    <section className="panel accounts" aria-label="Test accounts" data-testid="accounts">
      <div className="doc-head">
        <h2>Test accounts</h2>
        {list && !adding && <button className="ghost small" onClick={() => (setNotice(null), setAdding(true))} data-testid="acct-add">Add account…</button>}
      </div>
      <p className="muted small-text">
        Staging accounts the tests log in with. Add accounts that cannot sign up by themselves (for example admin accounts from the app team) here. Passwords are stored encrypted on this computer; tests and the AI never see them.
      </p>
      {needPassword.length > 0 && (
        <p className="small-text warn-text" data-testid="acct-need-password">
          {needPassword.map((a) => a.alias).join(', ')}: {needPassword.length === 1 ? 'the password is' : 'the passwords are'} missing or cannot be used on this computer. Use "Password…" to enter {needPassword.length === 1 ? 'it' : 'them'} again.
        </p>
      )}
      {errors.length > 0 && (
        <div className="error small-text" role="alert" data-testid="acct-errors">
          {errors.map((m) => <p key={m}>{m}</p>)}
          {conflict && <button className="ghost small" onClick={() => void load()} data-testid="acct-reload">Reload</button>}
        </div>
      )}
      {notice && <p className="note ok" role="status" data-testid="acct-notice">{notice}</p>}
      {adding && list && (
        <AddForm
          list={list}
          onCancel={() => setAdding(false)}
          onSubmit={async (a) => {
            const r = await invoke('accounts.add', { slug, expectedHash: list.hash, account: a });
            if (apply(r, r.ok ? `Added ${r.list.accounts[r.list.accounts.length - 1]?.alias ?? 'the account'}.` : '')) setAdding(false);
          }}
        />
      )}
      {list && accounts.length === 0 && !adding && <p className="muted small-text">No accounts yet.</p>}
      {shown.length > 0 && list && (
        <table className="doc-table acct-table" data-testid="acct-table">
          <thead>
            <tr><th>Account</th><th>Role</th><th>Purpose</th><th>Status</th><th>Password</th><th /></tr>
          </thead>
          <tbody>
            {shown.map((a) => (
              // Keyed by the file hash too: a reload or a saved change closes open editors with old values.
              <AccountRow key={`${a.alias}:${list.hash ?? ''}`} slug={slug} a={a} hash={list.hash} apply={apply} />
            ))}
          </tbody>
        </table>
      )}
      {retired.length > 0 && (
        <button className="link small-text" onClick={() => setShowRetired(!showRetired)} data-testid="acct-show-retired">
          {showRetired ? 'Hide' : 'Show'} retired and rejected ({retired.length})
        </button>
      )}
    </section>
  );
}

type Mode = null | 'edit' | 'password' | 'retire';

function AccountRow({ slug, a, hash, apply }: { slug: string; a: Account; hash: string | null; apply: (r: Result, msg: string) => boolean }) {
  const [mode, setMode] = useState<Mode>(null);
  const [email, setEmail] = useState(a.email);
  const [purpose, setPurpose] = useState(a.purpose ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const usable = a.status !== 'retired' && a.status !== 'rejected';
  const canPassword = a.status === 'active' || a.status === 'created';

  async function run(f: () => Promise<Result>, msg: string) {
    setBusy(true);
    try {
      if (apply(await f(), msg)) {
        setMode(null);
        setPassword('');
      }
    } catch (e) {
      apply({ ok: false, conflict: false, errors: [errText(e)] }, '');
    } finally {
      setBusy(false);
    }
  }
  const open = (m: Mode) => {
    setEmail(a.email);
    setPurpose(a.purpose ?? '');
    setPassword('');
    setMode(m);
  };

  return (
    <>
      <tr className={a.status} data-testid={`acct-${a.alias}`}>
        <td>
          <span className="mono">{a.alias}</span>
          <span className="muted file">{a.email}</span>
          {a.source === 'agent' && <span className="muted small-text block">proposed by the AI</span>}
        </td>
        <td className="mono">{a.role}</td>
        <td>{a.purpose ?? <span className="muted">—</span>}</td>
        <td><span className={`badge acct-${a.status}`}>{a.status}</span></td>
        <td className={a.password === 'ok' || a.password === 'none' ? '' : 'warn-text'} data-testid={`acct-${a.alias}-password`}>{PASSWORD_TEXT[a.password]}</td>
        <td className="row-end">
          {usable && !mode && (
            <div className="doc-actions">
              <button className="ghost small" onClick={() => open('edit')} data-testid={`acct-${a.alias}-edit`}>Edit</button>
              {canPassword && <button className="ghost small" onClick={() => open('password')} data-testid={`acct-${a.alias}-pw`}>Password…</button>}
              <button className="ghost small" onClick={() => open('retire')} data-testid={`acct-${a.alias}-retire`}>Retire…</button>
            </div>
          )}
        </td>
      </tr>
      {mode && (
        <tr className="acct-edit">
          <td colSpan={6}>
            {mode === 'edit' && (
              <form className="acct-inline" onSubmit={(e) => (e.preventDefault(), void run(() => invoke('accounts.edit', { slug, expectedHash: hash, alias: a.alias, email, purpose }), `Saved ${a.alias}.`))}>
                <label className="field"><span>Email{a.source !== 'manual' && <span className="muted small-text"> (registered by the app; cannot change)</span>}</span>
                  <input value={email} maxLength={254} disabled={a.source !== 'manual'} onChange={(e) => setEmail(e.target.value)} data-testid="acct-edit-email" /></label>
                <label className="field"><span>Purpose</span>
                  <input value={purpose} maxLength={500} onChange={(e) => setPurpose(e.target.value)} data-testid="acct-edit-purpose" /></label>
                <div className="row-actions">
                  <button type="submit" className="small" disabled={busy} data-testid="acct-edit-save">Save</button>
                  <button type="button" className="ghost small" onClick={() => setMode(null)}>Cancel</button>
                </div>
              </form>
            )}
            {mode === 'password' && (
              <form className="acct-inline" onSubmit={(e) => (e.preventDefault(), void run(() => invoke('accounts.setPassword', { slug, expectedHash: hash, alias: a.alias, password }), `Password of ${a.alias} stored.`))}>
                <label className="field"><span>New password for {a.alias}</span>
                  <input type="password" value={password} autoComplete="off" onChange={(e) => setPassword(e.target.value)} data-testid="acct-pw-input" /></label>
                <div className="row-actions">
                  <button type="submit" className="small" disabled={busy || !password} data-testid="acct-pw-save">Store password</button>
                  <button type="button" className="ghost small" onClick={() => setMode(null)}>Cancel</button>
                </div>
              </form>
            )}
            {mode === 'retire' && (
              <div className="row-actions" data-testid="acct-retire-confirm">
                <span className="small-text">Retire {a.alias}? Tests stop using it and its stored password is deleted. It stays in the list.</span>
                <button className="small" disabled={busy} onClick={() => void run(() => invoke('accounts.retire', { slug, expectedHash: hash, alias: a.alias }), `${a.alias} retired.`)} data-testid="acct-retire-yes">Yes, retire</button>
                <button className="ghost small" onClick={() => setMode(null)}>No</button>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function AddForm({ list, onCancel, onSubmit }: { list: List; onCancel: () => void; onSubmit: (a: { alias?: string; email: string; role: string; purpose?: string; password: string }) => Promise<void> }) {
  const [role, setRole] = useState(list.roles[0] ?? '');
  const [email, setEmail] = useState('');
  const [alias, setAlias] = useState('');
  const [purpose, setPurpose] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await onSubmit({ email, role, password, ...(alias.trim() ? { alias } : {}), ...(purpose.trim() ? { purpose } : {}) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="upload-form" onSubmit={submit} data-testid="acct-form">
      <div className="settings-grid">
        <label className="field"><span>Role</span>
          {list.roles.length ? (
            <select value={role} onChange={(e) => setRole(e.target.value)} data-testid="acct-role">
              {list.roles.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          ) : (
            <input className="mono" value={role} maxLength={40} onChange={(e) => setRole(e.target.value)} placeholder="admin" data-testid="acct-role" />
          )}
        </label>
        <label className="field"><span>Email</span>
          <input type="email" value={email} maxLength={254} autoComplete="off" onChange={(e) => setEmail(e.target.value)} placeholder="qa-shop-admin-01@mailinator.com" data-testid="acct-email" /></label>
        <label className="field"><span>Password</span>
          <input type="password" value={password} autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} data-testid="acct-password" /></label>
        <label className="field"><span>Alias <span className="muted small-text">(optional; tests use it)</span></span>
          <input className="mono" value={alias} maxLength={40} onChange={(e) => setAlias(e.target.value)} placeholder={role ? `${role}-01 (automatic)` : 'automatic'} data-testid="acct-alias" /></label>
        <label className="field acct-purpose"><span>Purpose <span className="muted small-text">(optional)</span></span>
          <input value={purpose} maxLength={500} onChange={(e) => setPurpose(e.target.value)} placeholder="Admin account from the app team" data-testid="acct-purpose" /></label>
      </div>
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !email.trim() || !role.trim() || !password} data-testid="acct-save">{busy ? 'Adding…' : 'Add as active'}</button>
        <button type="button" className="ghost" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}
