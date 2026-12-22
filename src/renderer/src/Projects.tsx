import { useState, type FormEvent, type ReactNode } from 'react';
import { invoke } from './api';
import { appFromForm, describeError, emptyForm, formFromApp, LOGIN_TYPES, slugFromName, type ProjectFormModel } from './projectForm';
import type { IpcResponse } from '../../shared/ipc';

export type ProjectList = IpcResponse<'project.list'>;
type Summary = ProjectList['projects'][number];

const platformText = (p: Summary['platforms']) => p.map((x) => (x === 'web' ? 'Web' : 'Android')).join(' + ');

// Top bar (FR-01 US-PM-02): every tab works on the selected project; the choice survives restarts.
export function ProjectSelector({ list, onSelect, onAdd }: { list: ProjectList | null; onSelect: (slug: string | null) => void; onAdd: () => void }) {
  const active = list?.projects.filter((p) => !p.archived) ?? [];
  return (
    <label className="project-select">
      <span className="visually-hidden">Project</span>
      <select
        data-testid="project-select"
        value={list?.selected ?? ''}
        disabled={!list}
        onChange={(e) => (e.target.value === '__add' ? onAdd() : onSelect(e.target.value || null))}
      >
        <option value="">{active.length ? 'Choose a project…' : 'No projects yet'}</option>
        {active.map((p) => (
          <option key={p.slug} value={p.slug}>
            {p.name}
          </option>
        ))}
        <option value="__add">+ Add project…</option>
      </select>
    </label>
  );
}

type Mode = { kind: 'view' } | { kind: 'create' } | { kind: 'edit'; slug: string; app: Record<string, unknown>; hash: string };

// Config tab, project part (FR-01 US-PM-01..03).
export function ProjectsPage({ list, onChanged, adding, onAddDone }: { list: ProjectList; onChanged: (select?: string | null) => Promise<void>; adding: boolean; onAddDone: () => void }) {
  const [mode, setMode] = useState<Mode>({ kind: 'view' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = adding ? ({ kind: 'create' } as const) : mode;

  const close = () => {
    setMode({ kind: 'view' });
    onAddDone();
  };

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }

  const edit = (slug: string) =>
    act(async () => {
      const r = await invoke('project.get', { slug });
      setMode({ kind: 'edit', slug, app: r.app, hash: r.hash });
    });
  const archive = (slug: string, archived: boolean) => act(async () => {
    await invoke('project.setArchived', { slug, archived });
    await onChanged();
  });

  if (current.kind !== 'view') {
    return (
      <ProjectForm
        key={current.kind === 'edit' ? current.slug : 'new'}
        original={current.kind === 'edit' ? { app: current.app, hash: current.hash, slug: current.slug } : null}
        onCancel={close}
        onSaved={async (slug) => {
          close();
          await onChanged(slug);
        }}
      />
    );
  }

  const selected = list.projects.find((p) => p.slug === list.selected) ?? null;
  const others = list.projects.filter((p) => !p.archived && p.slug !== list.selected);
  const archived = list.projects.filter((p) => p.archived);

  return (
    <section className="projects" aria-label="Projects">
      {error && <p className="error" role="alert">{error}</p>}
      {list.projects.length === 0 ? (
        <div className="panel empty-state">
          <h2>Add your first project</h2>
          <p className="muted">A project is one application under test: its staging URLs, allowed domains, login type and roles, or its Android package.</p>
          <button className="primary" onClick={() => setMode({ kind: 'create' })} data-testid="project-add">
            Add project <span className="arrow" aria-hidden="true">→</span>
          </button>
        </div>
      ) : (
        <>
          {selected ? (
            <div className="panel project-card" data-testid="project-current">
              <div>
                <p className="eyebrow">Selected project</p>
                <h2>{selected.name}</h2>
                <p className="muted mono">{selected.slug} · {platformText(selected.platforms)}</p>
              </div>
              <div className="row-actions">
                <button onClick={() => void edit(selected.slug)} disabled={busy}>Edit</button>
                <button className="ghost" onClick={() => void archive(selected.slug, true)} disabled={busy} data-testid="project-archive">Archive</button>
              </div>
            </div>
          ) : (
            <p className="muted">Choose a project in the top bar, or add one.</p>
          )}
          <div className="actions">
            <button onClick={() => setMode({ kind: 'create' })} data-testid="project-add">+ Add project</button>
          </div>
          {others.length > 0 && (
            <ProjectRows title="Other projects">
              {others.map((p) => (
                <li key={p.slug}>
                  <span><strong>{p.name}</strong> <span className="muted mono">{p.slug} · {platformText(p.platforms)}</span></span>
                  <span className="row-actions">
                    <button className="ghost" onClick={() => void act(() => onChanged(p.slug))} disabled={busy}>Select</button>
                    <button className="ghost" onClick={() => void edit(p.slug)} disabled={busy}>Edit</button>
                    <button className="ghost" onClick={() => void archive(p.slug, true)} disabled={busy}>Archive</button>
                  </span>
                </li>
              ))}
            </ProjectRows>
          )}
          {archived.length > 0 && (
            <ProjectRows title="Archived" testId="project-archived">
              {archived.map((p) => (
                <li key={p.slug}>
                  <span><strong>{p.name}</strong> <span className="muted mono">{p.slug}</span></span>
                  <button className="ghost" onClick={() => void archive(p.slug, false)} disabled={busy}>Unarchive</button>
                </li>
              ))}
            </ProjectRows>
          )}
        </>
      )}
      {list.problems.length > 0 && (
        <div className="warnings" role="status" data-testid="project-problems">
          <p>These folders in <code>apps/</code> are not usable projects:</p>
          <ul>{list.problems.map((p) => <li key={p.slug}><code>{p.slug}</code>: {p.error}</li>)}</ul>
        </div>
      )}
    </section>
  );
}

function ProjectRows({ title, testId, children }: { title: string; testId?: string; children: ReactNode }) {
  return (
    <div className="panel" data-testid={testId}>
      <h3 className="panel-title">{title}</h3>
      <ul className="project-rows">{children}</ul>
    </div>
  );
}

function ProjectForm({ original, onCancel, onSaved }: { original: { app: Record<string, unknown>; hash: string; slug: string } | null; onCancel: () => void; onSaved: (slug: string) => Promise<void> }) {
  const [f, setF] = useState<ProjectFormModel>(() => (original ? formFromApp(original.app) : emptyForm()));
  const [slugTouched, setSlugTouched] = useState(original !== null);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof ProjectFormModel>(k: K, v: ProjectFormModel[K]) => setF((x) => ({ ...x, [k]: v }));
  const creating = original === null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErrors([]);
    try {
      const app = appFromForm(f, original?.app ?? null);
      const r = original
        ? await invoke('project.save', { mode: 'update', slug: original.slug, app, expectedHash: original.hash })
        : await invoke('project.save', { mode: 'create', app });
      if (r.ok) await onSaved(r.slug);
      else setErrors(r.errors.map(describeError));
    } catch (err) {
      setErrors([String(err instanceof Error ? err.message : err)]);
    } finally {
      setBusy(false);
    }
  }

  const needsLoginCheck = f.loginType !== 'custom';
  return (
    <form className="panel project-form" onSubmit={submit} aria-labelledby="project-form-title" data-testid="project-form">
      <h2 id="project-form-title">{creating ? 'Add project' : `Edit ${original.slug}`}</h2>

      <fieldset>
        <legend>Project</legend>
        <div className="form-grid">
          <Field label="Name">
            <input value={f.name} maxLength={200} autoFocus onChange={(e) => setF((x) => ({ ...x, name: e.target.value, slug: slugTouched ? x.slug : slugFromName(e.target.value) }))} placeholder="Demo Shop" data-testid="pf-name" />
          </Field>
          <Field label="Slug" hint={creating ? 'a-z, 0-9 and -; cannot change later' : 'cannot change'}>
            <input className="mono" value={f.slug} maxLength={40} disabled={!creating} onChange={(e) => { setSlugTouched(true); set('slug', e.target.value.toLowerCase()); }} placeholder="demo-shop" data-testid="pf-slug" />
          </Field>
        </div>
        <div className="checks" role="group" aria-label="Platforms">
          <label><input type="checkbox" checked={f.web} onChange={(e) => set('web', e.target.checked)} data-testid="pf-web" /> Web</label>
          <label><input type="checkbox" checked={f.android} onChange={(e) => set('android', e.target.checked)} data-testid="pf-android" /> Android</label>
        </div>
      </fieldset>

      {f.web && (
        <fieldset>
          <legend>Web (staging)</legend>
          <div className="field">
            <span className="label">Staging URLs <span className="hint">a short name and the URL, e.g. main, admin</span></span>
            {f.baseUrls.map((r, i) => (
              <span className="url-row" key={i}>
                <input className="mono key" value={r.key} maxLength={30} aria-label="URL name" onChange={(e) => set('baseUrls', f.baseUrls.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} />
                <input value={r.url} aria-label="Staging URL" placeholder="https://staging.example.com/" onChange={(e) => set('baseUrls', f.baseUrls.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))} data-testid={`pf-url-${i}`} />
                {f.baseUrls.length > 1 && <button type="button" className="ghost" aria-label="Remove URL" onClick={() => set('baseUrls', f.baseUrls.filter((_, j) => j !== i))}>×</button>}
              </span>
            ))}
            <span><button type="button" className="ghost small" onClick={() => set('baseUrls', [...f.baseUrls, { key: '', url: '' }])}>+ URL</button></span>
          </div>
          <div className="form-grid">
            <Field label="Allowed domains" hint="one per line; *.example.com for sub-domains">
              <textarea rows={3} value={f.allowedDomains} onChange={(e) => set('allowedDomains', e.target.value)} placeholder="staging.example.com" data-testid="pf-allowed" />
            </Field>
            <Field label="Third-party domains" hint="optional; payment, maps…">
              <textarea rows={3} value={f.thirdParty} onChange={(e) => set('thirdParty', e.target.value)} />
            </Field>
            <Field label="Login type">
              <select value={f.loginType} onChange={(e) => set('loginType', e.target.value as ProjectFormModel['loginType'])} data-testid="pf-login">
                {LOGIN_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Roles" hint="comma separated">
              <input value={f.roles} onChange={(e) => set('roles', e.target.value)} placeholder="admin, buyer" data-testid="pf-roles" />
            </Field>
            {needsLoginCheck && (
              <>
                <Field label="Login check URL" hint="a page only a logged-in user sees">
                  <input value={f.loginCheckUrl} onChange={(e) => set('loginCheckUrl', e.target.value)} placeholder="https://staging.example.com/account" data-testid="pf-check-url" />
                </Field>
                <Field label="Logged-in selector" hint="visible only when logged in">
                  <input className="mono" value={f.loggedInSelector} onChange={(e) => set('loggedInSelector', e.target.value)} placeholder="[data-test=avatar]" data-testid="pf-check-sel" />
                </Field>
              </>
            )}
          </div>
        </fieldset>
      )}

      {f.android && (
        <fieldset>
          <legend>Android (staging build)</legend>
          <div className="form-grid">
            <Field label="Package name">
              <input className="mono" value={f.packageName} onChange={(e) => set('packageName', e.target.value)} placeholder="com.example.app.staging" data-testid="pf-package" />
            </Field>
            <Field label="Launch activity" hint="optional">
              <input className="mono" value={f.launchActivity} onChange={(e) => set('launchActivity', e.target.value)} />
            </Field>
            <Field label="Staging version pattern" hint="regex on versionName">
              <input className="mono" value={f.versionNamePattern} onChange={(e) => set('versionNamePattern', e.target.value)} placeholder="-staging$" data-testid="pf-version" />
            </Field>
            <Field label="Staging-only element" hint="optional selector shown at launch">
              <input className="mono" value={f.launchSelector} onChange={(e) => set('launchSelector', e.target.value)} />
            </Field>
          </div>
          <p className="fineprint">At least one staging check is required, so a production build is never tested.</p>
        </fieldset>
      )}

      <fieldset>
        <legend>Optional</legend>
        <div className="form-grid">
          <Field label="Jira project key">
            <input className="mono" value={f.jiraProjectKey} onChange={(e) => set('jiraProjectKey', e.target.value.toUpperCase())} placeholder="SHOP" />
          </Field>
          <Field label="Jira issue type">
            <input value={f.jiraIssueType} onChange={(e) => set('jiraIssueType', e.target.value)} placeholder="Bug" />
          </Field>
          <Field label="Source repository" hint="https:// or git@">
            <input className="mono" value={f.repoUrl} onChange={(e) => set('repoUrl', e.target.value)} />
          </Field>
          <Field label="Branch">
            <input className="mono" value={f.branch} onChange={(e) => set('branch', e.target.value)} placeholder="develop" />
          </Field>
        </div>
      </fieldset>

      {errors.length > 0 && (
        <div className="readonly" role="alert" data-testid="pf-errors">
          <p>Not saved:</p>
          <ul>{errors.map((m, i) => <li key={i}>{m}</li>)}</ul>
        </div>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy} data-testid="pf-save">
          {busy ? 'Saving…' : creating ? 'Create project' : 'Save changes'}
        </button>
        <button type="button" className="ghost" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="label">
        {label}
        {hint && <span className="hint">{hint}</span>}
      </span>
      {children}
    </label>
  );
}
