import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';
import {
  AI_CHANGED_EVENT,
  duration,
  editForm,
  EFFORT_LABEL,
  findPreset,
  formDefaults,
  grouped,
  hostOf,
  KEY_HEADER_LABEL,
  KEY_STATE_TEXT,
  KIND_LABEL,
  newForm,
  presetKey,
  saveRequest,
  sharingText,
  STEP_STATE_TEXT,
  stepRows,
  switchPreset,
  topBarText,
  type AiForm,
  type ApiProfileDto,
  type Preset,
  type ProfileDto,
  type ProfilesList,
} from './aiForm';

// Settings → AI providers (F1-06a; Universal AI UA-10, UA-12; design §2.1, §3.8): the active profile's
// status; the Claude Code card (found, supported version, signed in, G-16) with its data-sharing
// acceptance (G3r M7); every API profile as a card with its write-only key field, the data-sharing text
// for its exact address, Test connection and its report, Use for AI jobs, Edit, Clear key and Remove;
// the add/edit form with the presets; Reset when the settings file is damaged. No key ever comes back
// from the main process: a card shows only whether one is stored.

type ClaudeCard = IpcResponse<'ai.claudeCode.status'>;
type AiState = IpcResponse<'ai.status'>;
type TestRun = IpcResponse<'ai.profiles.test'>;
interface AiLoaded {
  card: ClaudeCard | null;
  status: AiState;
  profiles: ProfilesList;
}
const SOURCE_LABEL: Record<string, string> = { settings: 'chosen in Settings', install: 'install location', ide: 'IDE extension', path: 'PATH' };
const CLAUDE_SHARING = "Documents, release notes and source are sent to Anthropic through Claude Code; your Claude account's own data settings apply.";
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);
/** Tells the top bar to read the AI status again. */
const announce = () => window.dispatchEvent(new Event(AI_CHANGED_EVENT));
const isApiProfile = (p: ProfileDto): p is ApiProfileDto => p.kind !== 'claude-code';

/** The Claude Code card first, then the active profile's status (it reuses that check) and the profiles. */
async function loadAi(card: () => Promise<ClaudeCard | null>): Promise<AiLoaded> {
  const c = await card();
  const [status, profiles] = await Promise.all([invoke('ai.status', { refresh: false }), invoke('ai.profiles.list', {})]);
  return { card: c, status, profiles };
}

export function AiPanel() {
  const [card, setCard] = useState<ClaudeCard | null>(null);
  const [status, setStatus] = useState<AiState | null>(null);
  const [profiles, setProfiles] = useState<ProfilesList | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [form, setForm] = useState<AiForm | null>(null);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [runs, setRuns] = useState<Record<string, TestRun>>({});
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const show = useCallback((r: AiLoaded) => {
    if (r.card) setCard(r.card);
    setStatus(r.status);
    setProfiles(r.profiles);
  }, []);
  const run = useCallback(
    async (f: () => Promise<ClaudeCard | null>) => {
      setBusy(true);
      setError(null);
      try {
        show(await loadAi(f));
        announce();
      } catch (e) {
        setError(errText(e));
      } finally {
        setBusy(false);
      }
    },
    [show],
  );
  useEffect(() => {
    // First load (busy starts true); later checks go through run().
    loadAi(() => invoke('ai.claudeCode.status', { refresh: false })).then(
      (r) => {
        show(r);
        setBusy(false);
      },
      (e: unknown) => {
        setError(errText(e));
        setBusy(false);
      },
    );
    invoke('ai.profiles.presets', {}).then(
      (r) => setPresets(r.presets),
      (e: unknown) => setError(errText(e)),
    );
  }, [show]);

  const choose = (auto: boolean) =>
    run(async () => {
      const r = await invoke('ai.chooseBinary', { auto });
      if (r.ok) return r.status;
      if (r.error) setError(r.error);
      return null;
    });
  // A profile change; the card keeps its last check, status and profiles are read again.
  const change = (f: () => Promise<string[]>) =>
    run(async () => {
      const errors = await f();
      if (errors.length > 0) setError(errors.join(' '));
      return null;
    });
  const result = (r: { ok: true } | { ok: false; errors: string[] }): string[] => (r.ok ? [] : r.errors);
  const switchToClaude = (id: string, accepted: boolean) =>
    change(async () => {
      if (!accepted) {
        const a = await invoke('ai.profiles.acceptPrivacy', { id });
        if (!a.ok) return a.errors;
      }
      return result(await invoke('ai.profiles.activate', { id }));
    });
  const reset = () =>
    change(async () => {
      await invoke('ai.profiles.reset', {});
      setConfirmReset(false);
      return [];
    });

  const apiProfiles = profiles?.state === 'ok' ? profiles.profiles.filter(isApiProfile) : [];

  async function saveForm() {
    if (!form) return;
    const preset = findPreset(presets, form.kind, form.preset);
    if (!preset) return setFormErrors(['Choose a provider.']);
    const built = saveRequest(form, preset);
    if (!built.ok) return setFormErrors(built.errors);
    const before = new Set(apiProfiles.map((p) => p.id));
    setBusy(true);
    setFormErrors([]);
    try {
      const r = await invoke('ai.profiles.save', built.req);
      if (!r.ok) return setFormErrors(r.errors);
      setProfiles(r.view);
      setForm(null);
      // A new profile that sends a key: its key field opens next.
      const added = r.view.state === 'ok' ? r.view.profiles.filter(isApiProfile).find((p) => !before.has(p.id)) : undefined;
      if (added && added.authHeader !== 'none') setKeyFor(added.id);
      setStatus(await invoke('ai.status', { refresh: false }));
      announce();
    } catch (e) {
      setFormErrors([errText(e)]);
    } finally {
      setBusy(false);
    }
  }

  async function saveKey(id: string, key: string): Promise<void> {
    await change(async () => {
      const errors = result(await invoke('ai.profiles.setKey', { id, key }));
      if (errors.length === 0) setKeyFor(null);
      return errors;
    });
  }

  async function test(id: string) {
    setTesting(id);
    setError(null);
    try {
      const r = await invoke('ai.profiles.test', { id });
      setRuns((m) => ({ ...m, [id]: r }));
      if (r.ok) setProfiles(r.view);
      setStatus(await invoke('ai.status', { refresh: false }));
      announce();
    } catch (e) {
      setError(errText(e));
    } finally {
      setTesting(null);
    }
  }

  const claude = profiles?.state === 'ok' ? (profiles.profiles.find((p) => p.kind === 'claude-code') ?? null) : null;
  // The same "paused" as the top bar: the daily cap is reached, or the provider's quota resets after the status was checked.
  const paused = status !== null && topBarText(status, Date.parse(status.checkedAt)).state === 'paused';
  const other = status?.profile && status.profile.kind !== 'claude-code' ? status.profile : null;
  const activeId = profiles?.state === 'ok' ? profiles.active : null;

  return (
    <section className="panel" aria-label="AI providers" data-testid="ai">
      <div className="doc-head">
        <h2>AI providers</h2>
        <button className="ghost small" onClick={() => void run(() => invoke('ai.claudeCode.status', { refresh: true }))} disabled={busy} data-testid="ai-refresh">
          {busy ? 'Checking…' : 'Check again'}
        </button>
      </div>
      {error && <p className="error" role="alert" data-testid="ai-error">{error}</p>}
      {status && (
        <>
          <p className={`ai-state ${!status.ready ? 'error' : paused ? 'warn-text' : 'ok-text'}`} data-testid="ai-state">
            {status.ready && status.profile ? `AI is ${paused ? 'paused' : 'ready'} (${status.profile.name}).` : 'AI is off.'}
          </p>
          {status.blockers.length > 0 && (
            <ul className="error small-text" data-testid="ai-blockers">
              {status.blockers.map((b) => <li key={b}>{b}</li>)}
            </ul>
          )}
          {status.warnings.map((w) => <p key={w} className="small-text warn-text" data-testid="ai-warning">{w}</p>)}
        </>
      )}
      {profiles?.state === 'damaged' &&
        (confirmReset ? (
          <span className="row-actions" data-testid="ai-reset-confirm">
            <span className="muted small-text">Delete the AI settings and every stored AI key on this computer? Claude Code then has to be switched on again.</span>
            <button className="small" onClick={() => void reset()} disabled={busy} data-testid="ai-reset-yes">Yes, reset</button>
            <button className="ghost small" onClick={() => setConfirmReset(false)}>No</button>
          </span>
        ) : (
          <button className="ghost small" onClick={() => setConfirmReset(true)} disabled={busy} data-testid="ai-reset">Reset AI settings…</button>
        ))}

      <h3 className="panel-title ai-sub">Claude Code</h3>
      <p className="muted small-text">QA Workbench runs your own Claude Code sign-in for AI jobs. Account details are never read or stored.</p>
      {claude && (
        <div className="small-text" data-testid="ai-sharing">
          <p className={claude.dataSharingAcceptedAt ? 'muted' : undefined}>
            {CLAUDE_SHARING}
            {claude.dataSharingAcceptedAt &&
              (claude.dataSharingCarriedOver ? ' Accepted (carried over from your earlier use of Claude Code).' : ` Accepted on ${new Date(claude.dataSharingAcceptedAt).toLocaleDateString()}.`)}
          </p>
          {claude.active ? (
            <span className="badge current" data-testid="ai-claude-active">Used for AI jobs</span>
          ) : (
            <div className="row-actions">
              <button className="small" onClick={() => void switchToClaude(claude.id, claude.dataSharingAcceptedAt !== null)} disabled={busy} data-testid="ai-use-claude">
                {claude.dataSharingAcceptedAt ? 'Use Claude Code for AI jobs' : 'Accept and use Claude Code'}
              </button>
              {other && <span className="muted">AI jobs now use "{other.name}".</span>}
            </div>
          )}
        </div>
      )}
      {card && (
        <>
          <dl className="src-facts">
            <dt>Program</dt>
            <dd className="mono" data-testid="ai-binary">{card.binary ? card.binary.path : '—'}{card.binary && <span className="muted"> ({SOURCE_LABEL[card.binary.source]})</span>}</dd>
            <dt>Version</dt>
            <dd data-testid="ai-version">{card.version ?? '—'} <span className="muted small-text">(supported from {card.min}; tested up to {card.maxTested})</span></dd>
            <dt>Signed in</dt>
            <dd data-testid="ai-auth">{card.auth === 'signed-in' ? `Yes${card.authMethod ? ` (${card.authMethod})` : ''}` : card.auth === 'signed-out' ? 'No' : 'Unknown'}</dd>
            <dt>Checked</dt>
            <dd>{new Date(card.checkedAt).toLocaleString()}</dd>
          </dl>
          {!claude?.active && card.blockers.length > 0 && (
            <ul className="error small-text" data-testid="ai-claude-blockers">
              {card.blockers.map((b) => <li key={b}>{b}</li>)}
            </ul>
          )}
          <div className="row-actions ai-actions">
            <button className="ghost small" onClick={() => void choose(false)} disabled={busy} data-testid="ai-choose">Choose program…</button>
            {(card.binary?.source === 'settings' || card.binaryProblem) && (
              <button className="ghost small" onClick={() => void choose(true)} disabled={busy} data-testid="ai-auto">Use automatic detection</button>
            )}
          </div>
          <h3 className="panel-title ai-sub">Personal Claude instructions</h3>
          {card.personal.exclusionVerified ? (
            <p className="small-text muted" data-testid="ai-personal">Your personal instructions (~/.claude/CLAUDE.md) are not used by QA Workbench jobs on this system (verified).</p>
          ) : card.personal.exists ? (
            <label className="small-text check" data-testid="ai-personal">
              <input type="checkbox" checked={card.personal.accepted} disabled={busy} onChange={(e) => void run(() => invoke('ai.setPersonalInstructions', { accepted: e.target.checked }))} data-testid="ai-personal-accept" />
              Your personal Claude instructions (~/.claude/CLAUDE.md) apply to QA Workbench jobs. Leave unchecked to keep AI jobs off on this system.
            </label>
          ) : (
            <p className="small-text muted" data-testid="ai-personal">No personal instructions file (~/.claude/CLAUDE.md) found.</p>
          )}
        </>
      )}

      {profiles?.state === 'ok' && (
        <>
          <h3 className="panel-title ai-sub">Providers with an API key</h3>
          <p className="muted small-text">
            Add a provider, enter its API key, accept what is sent to its address, test the connection, then use it for AI jobs. Keys are stored encrypted on this computer and are never shown again.
          </p>
          {apiProfiles.map((p) => (
            <ApiCard
              key={p.id}
              p={p}
              preset={findPreset(presets, p.kind, p.preset)}
              active={p.id === activeId}
              busy={busy}
              testing={testing}
              run={runs[p.id]}
              keyOpen={keyFor === p.id}
              removing={confirmRemove === p.id}
              on={{
                edit: () => {
                  setFormErrors([]);
                  setForm(editForm(p));
                },
                openKey: () => setKeyFor(p.id),
                closeKey: () => setKeyFor(null),
                saveKey: (key) => saveKey(p.id, key),
                clearKey: () => void change(async () => result(await invoke('ai.profiles.clearKey', { id: p.id }))),
                accept: () => void change(async () => result(await invoke('ai.profiles.acceptPrivacy', { id: p.id, origin: p.origin }))),
                test: () => void test(p.id),
                use: () => void change(async () => result(await invoke('ai.profiles.activate', { id: p.id }))),
                stop: () => void change(async () => result(await invoke('ai.profiles.activate', { id: null }))),
                askRemove: () => setConfirmRemove(p.id),
                cancelRemove: () => setConfirmRemove(null),
                remove: () =>
                  void change(async () => {
                    setConfirmRemove(null);
                    if (form?.id === p.id) setForm(null);
                    return result(await invoke('ai.profiles.remove', { id: p.id }));
                  }),
              }}
            />
          ))}
          {form ? (
            <ProfileForm form={form} presets={presets} busy={busy} errors={formErrors} onChange={setForm} onSave={() => void saveForm()} onCancel={() => (setForm(null), setFormErrors([]))} />
          ) : (
            <button
              className="small ai-add"
              onClick={() => {
                const first = presets[0];
                if (!first) return;
                setFormErrors([]);
                setForm(newForm(first));
              }}
              disabled={busy || presets.length === 0}
              data-testid="ai-add"
            >
              Add a provider…
            </button>
          )}
        </>
      )}
    </section>
  );
}

interface CardActions {
  edit: () => void;
  openKey: () => void;
  closeKey: () => void;
  saveKey: (key: string) => Promise<void>;
  clearKey: () => void;
  accept: () => void;
  test: () => void;
  use: () => void;
  stop: () => void;
  askRemove: () => void;
  cancelRemove: () => void;
  remove: () => void;
}

function ApiCard({ p, preset, active, busy, testing, run, keyOpen, removing, on }: {
  p: ApiProfileDto;
  preset: Preset | null;
  active: boolean;
  busy: boolean;
  /** The profile being tested now, if any. */
  testing: string | null;
  /** This session's last Test connection of this profile. */
  run: TestRun | undefined;
  keyOpen: boolean;
  removing: boolean;
  on: CardActions;
}) {
  const t = p.lastTest;
  const qualified = p.qualification?.passed === true && p.qualification.model === p.model;
  return (
    <article className={active ? 'ai-card active' : 'ai-card'} data-testid="ai-card" data-profile={p.id} aria-label={p.name}>
      <div className="ai-card-head">
        <div>
          <h4 className="ai-card-name">{p.name}</h4>
          <p className="muted small-text">{KIND_LABEL[p.kind]} · {preset?.label ?? p.preset}</p>
        </div>
        <div className="ai-chips">
          {active && <span className="badge current" data-testid="ai-active">Used for AI jobs</span>}
          {preset?.untested && (
            <span className="chip warn-chip" title="This provider type has not been tried against the live service yet." data-testid="ai-untested">untested</span>
          )}
          {!qualified && (
            <span className="chip" title="This model has not passed the qualification check; its results may be weak. Every proposal is still validated and needs your approval." data-testid="ai-unqualified">
              not qualified
            </span>
          )}
        </div>
      </div>
      <dl className="src-facts">
        <dt>Model</dt>
        <dd className="mono">{p.model} <span className="muted">at {hostOf(p.origin)}</span></dd>
        <dt>Address</dt>
        <dd className="mono">{p.baseUrl}</dd>
        <dt>Key header</dt>
        <dd>{KEY_HEADER_LABEL[p.authHeader]}</dd>
        <dt>API key</dt>
        <dd data-testid="ai-card-key">
          {KEY_STATE_TEXT[p.key]}
          {p.keyProblem && <span className="warn-text"> ({p.keyProblem})</span>}
        </dd>
        <dt>Limits</dt>
        <dd className="small-text">
          context {grouped(p.contextTokens)} · output {grouped(p.maxOutputTokens)} · timeout {p.requestTimeoutS} s{p.reasoningEffort ? ` · effort ${EFFORT_LABEL[p.reasoningEffort].toLowerCase()}` : ''} · daily cap{' '}
          {p.dailyTokenCap === null ? 'off' : `${grouped(p.dailyTokenCap)} tokens`}
        </dd>
        <dt>Last test</dt>
        <dd data-testid="ai-card-test">
          {t ? (
            <>
              <span className={t.ok ? 'ok-text' : 'error'}>{t.ok ? 'passed' : 'failed'}</span> <span className="muted">{new Date(t.at).toLocaleString()}</span>
              {t.model && t.model !== p.model && <span className="muted"> (with {t.model})</span>}
              <span className="small-text">: {t.message}</span>
            </>
          ) : (
            <span className="muted">not tested yet</span>
          )}
        </dd>
      </dl>

      {p.authHeader !== 'none' &&
        (keyOpen ? (
          <KeyEntry name={p.name} replacing={p.key === 'ok'} busy={busy} onSave={on.saveKey} onCancel={on.closeKey} />
        ) : (
          <div className="row-actions">
            <button className="small" onClick={on.openKey} disabled={busy} data-testid="ai-key-enter">{p.key === 'ok' ? 'Replace key…' : 'Enter API key…'}</button>
            {p.key !== 'missing' && <button className="ghost small" onClick={on.clearKey} disabled={busy} data-testid="ai-key-clear">Clear key</button>}
          </div>
        ))}

      <div className="small-text" data-testid="ai-card-sharing">
        <p className={p.privacyAccepted ? 'muted' : undefined}>
          {sharingText(p)}
          {p.privacyAccepted && ' Accepted.'}
        </p>
        {!p.privacyAccepted && <button className="small" onClick={on.accept} disabled={busy} data-testid="ai-accept">Accept</button>}
      </div>

      {run && <TestReportView run={run} keyless={p.authHeader === 'none'} />}

      <div className="row-actions ai-card-actions">
        <button className="small" onClick={on.test} disabled={busy || testing !== null} data-testid="ai-test">
          {testing === p.id ? 'Testing… (up to 2 minutes)' : 'Test connection'}
        </button>
        {active ? (
          <button className="ghost small" onClick={on.stop} disabled={busy} data-testid="ai-stop">Turn AI off</button>
        ) : (
          <button className="small" onClick={on.use} disabled={busy || !p.privacyAccepted} title={p.privacyAccepted ? undefined : 'Accept the data sharing first.'} data-testid="ai-use">
            Use for AI jobs
          </button>
        )}
        <button className="ghost small" onClick={on.edit} disabled={busy} data-testid="ai-edit">Edit</button>
        {removing ? (
          <span className="row-actions" data-testid="ai-remove-confirm">
            <span className="muted small-text">Remove "{p.name}" and its stored key from this computer?</span>
            <button className="small" onClick={on.remove} disabled={busy} data-testid="ai-remove-yes">Yes, remove</button>
            <button className="ghost small" onClick={on.cancelRemove}>No</button>
          </span>
        ) : (
          <button className="ghost small" onClick={on.askRemove} disabled={busy} data-testid="ai-remove">Remove…</button>
        )}
      </div>
    </article>
  );
}

/** Write-only: the typed key lives only in this field and is cleared as soon as it is sent. */
function KeyEntry({ name, replacing, busy, onSave, onCancel }: { name: string; replacing: boolean; busy: boolean; onSave: (key: string) => Promise<void>; onCancel: () => void }) {
  const [key, setKey] = useState('');
  return (
    <form
      className="ai-key"
      onSubmit={(e) => {
        e.preventDefault();
        const k = key;
        setKey('');
        void onSave(k);
      }}
      data-testid="ai-key-form"
    >
      <input
        type="password"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        placeholder={replacing ? 'paste the new API key' : 'paste the API key'}
        aria-label={`API key of ${name}`}
        data-testid="ai-key-input"
      />
      <button className="small" type="submit" disabled={busy || key.trim() === ''} data-testid="ai-key-save">Save key</button>
      <button className="ghost small" type="button" onClick={() => (setKey(''), onCancel())} data-testid="ai-key-cancel">Cancel</button>
    </form>
  );
}

function TestReportView({ run, keyless }: { run: TestRun; keyless: boolean }) {
  if (!run.ok) {
    return (
      <div className="ai-report" data-testid="ai-report">
        {run.errors.map((m) => <p key={m} className="error small-text">{m}</p>)}
      </div>
    );
  }
  const r = run.report;
  return (
    <div className="ai-report" data-testid="ai-report">
      <p className={r.passed ? 'ok-text small-text' : 'error small-text'} data-testid="ai-report-message">{r.message}</p>
      {r.steps && (
        <ul className="reach">
          {stepRows(r.steps, keyless).map((s) => (
            <li key={s.key} className={s.state === 'ok' ? 'ok' : s.state === 'failed' ? 'bad' : 'muted'} data-testid="ai-report-step">
              {s.label}: {STEP_STATE_TEXT[s.state]}
            </li>
          ))}
        </ul>
      )}
      <p className="muted small-text">
        {duration(r.durationMs)}
        {r.answeredBy && ` · answered by ${r.answeredBy}`}
        {r.modelLimits && ` · model limits: input ${r.modelLimits.maxInputTokens === null ? 'unknown' : grouped(r.modelLimits.maxInputTokens)}, output ${r.modelLimits.maxOutputTokens === null ? 'unknown' : grouped(r.modelLimits.maxOutputTokens)}`}
      </p>
      {run.notSaved && <p className="warn-text small-text" data-testid="ai-report-notsaved">{run.notSaved}</p>}
    </div>
  );
}

function ProfileForm({ form, presets, busy, errors, onChange, onSave, onCancel }: {
  form: AiForm;
  presets: Preset[];
  busy: boolean;
  errors: string[];
  onChange: (f: AiForm) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const preset = findPreset(presets, form.kind, form.preset);
  // The kind of an existing profile cannot change: only its own kind's presets are offered.
  const choices = form.id === null ? presets : presets.filter((p) => p.kind === form.kind);
  const kinds = [...new Set(choices.map((p) => p.kind))];
  const d = preset ? formDefaults(form, preset) : null;
  const set = (patch: Partial<AiForm>) => onChange({ ...form, ...patch });
  return (
    <form
      className="ai-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      aria-label={form.id ? 'Edit AI provider' : 'Add an AI provider'}
      data-testid="ai-form"
    >
      <h3 className="panel-title">{form.id ? `Edit "${form.name}"` : 'Add an AI provider'}</h3>
      <div className="settings-grid">
        <label className="field">
          <span>Provider</span>
          <select
            value={presetKey({ kind: form.kind, id: form.preset })}
            onChange={(e) => {
              const to = choices.find((p) => presetKey(p) === e.target.value);
              if (to) onChange(switchPreset(form, preset, to));
            }}
            data-testid="ai-form-preset"
          >
            {kinds.map((k) => (
              <optgroup key={k} label={KIND_LABEL[k]}>
                {choices
                  .filter((p) => p.kind === k)
                  .map((p) => (
                    <option key={presetKey(p)} value={presetKey(p)}>
                      {p.label}
                      {p.untested ? ' (untested)' : ''}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Name</span>
          <input value={form.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} data-testid="ai-form-name" />
        </label>
        <label className="field">
          <span>Base URL</span>
          <input className="mono" value={form.baseUrl} placeholder="https://…" spellCheck={false} onChange={(e) => set({ baseUrl: e.target.value })} data-testid="ai-form-base" />
        </label>
        <label className="field">
          <span>Model</span>
          <input
            className="mono"
            value={form.model}
            list={preset && preset.models.length > 0 ? 'ai-form-models' : undefined}
            placeholder="as the provider writes it"
            spellCheck={false}
            onChange={(e) => set({ model: e.target.value })}
            data-testid="ai-form-model"
          />
          {preset && preset.models.length > 0 && (
            <datalist id="ai-form-models">
              {preset.models.map((m) => <option key={m} value={m} />)}
            </datalist>
          )}
        </label>
        <label className="field">
          <span>Key header</span>
          <select value={form.authHeader} onChange={(e) => set({ authHeader: e.target.value as AiForm['authHeader'] })} data-testid="ai-form-header">
            {(preset?.authHeaders ?? [form.authHeader]).map((h) => (
              <option key={h} value={h}>{KEY_HEADER_LABEL[h]}</option>
            ))}
          </select>
        </label>
      </div>
      {preset && (
        <p className="small-text muted" data-testid="ai-form-help">
          {preset.help}
          {preset.untested && <span className="warn-text"> This provider type has not been tried against the live service yet (untested).</span>}
        </p>
      )}
      <details className="ai-advanced" data-testid="ai-form-advanced">
        <summary className="small-text">Advanced settings</summary>
        <div className="settings-grid">
          <label className="field">
            <span>Context size (tokens)</span>
            <input inputMode="numeric" value={form.contextTokens} placeholder={d ? `default ${grouped(d.contextTokens)}` : ''} onChange={(e) => set({ contextTokens: e.target.value })} data-testid="ai-form-context" />
          </label>
          <label className="field">
            <span>Output limit (tokens)</span>
            <input inputMode="numeric" value={form.maxOutputTokens} placeholder={d ? `default ${grouped(d.maxOutputTokens)}` : ''} onChange={(e) => set({ maxOutputTokens: e.target.value })} data-testid="ai-form-output" />
          </label>
          {preset?.effort && (
            <label className="field">
              <span>Reasoning effort</span>
              <select value={form.reasoningEffort} onChange={(e) => set({ reasoningEffort: e.target.value as AiForm['reasoningEffort'] })} data-testid="ai-form-effort">
                <option value="">Provider default</option>
                {(Object.keys(EFFORT_LABEL) as (keyof typeof EFFORT_LABEL)[]).map((k) => (
                  <option key={k} value={k}>{EFFORT_LABEL[k]}</option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            <span>Request timeout (seconds)</span>
            <input inputMode="numeric" value={form.requestTimeoutS} placeholder={d ? `default ${d.requestTimeoutS}` : ''} onChange={(e) => set({ requestTimeoutS: e.target.value })} data-testid="ai-form-timeout" />
          </label>
          <label className="field">
            <span>Daily token cap</span>
            <input inputMode="numeric" value={form.dailyTokenCap} placeholder="off" onChange={(e) => set({ dailyTokenCap: e.target.value })} data-testid="ai-form-cap" />
          </label>
          {form.kind === 'openai-chat' && (
            <label className="field">
              <span>Output token field</span>
              <select value={form.tokenField} onChange={(e) => set({ tokenField: e.target.value as AiForm['tokenField'] })} data-testid="ai-form-token">
                <option value="">Provider default</option>
                <option value="max_completion_tokens">max_completion_tokens</option>
                <option value="max_tokens">max_tokens</option>
              </select>
            </label>
          )}
        </div>
      </details>
      {errors.length > 0 && (
        <ul className="error small-text" role="alert" data-testid="ai-form-errors">
          {errors.map((m) => <li key={m}>{m}</li>)}
        </ul>
      )}
      <div className="row-actions">
        <button className="primary small" type="submit" disabled={busy || !preset} data-testid="ai-form-save">{form.id ? 'Save' : 'Add'}</button>
        <button className="ghost small" type="button" onClick={onCancel} data-testid="ai-form-cancel">Cancel</button>
      </div>
      {form.id === null && <p className="small-text muted">You enter the API key after adding, on the provider's card.</p>}
    </form>
  );
}
