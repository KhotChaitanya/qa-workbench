import { useCallback, useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';
import { excludeListProblems } from '../../shared/sourceExcludes';
import { AboutPanel, DataFolderPanel } from './SettingsAbout';
import { JiraPanel } from './SettingsJira';
import { WorkbenchPanel } from './SettingsWorkbench';

// Settings tab (FR-17): AI providers (F1-06a, UA-10), identity, run defaults and production blocklists, Jira,
// excluded source files (F1-05b), data folder and About (F1-06b).
export function SettingsPage() {
  return (
    <section className="settings" aria-label="Settings">
      <AiPanel />
      <WorkbenchPanel />
      <JiraPanel />
      <SourceExcludesPanel />
      <DataFolderPanel />
      <AboutPanel />
    </section>
  );
}

type ClaudeCard = IpcResponse<'ai.claudeCode.status'>;
type AiState = IpcResponse<'ai.status'>;
type AiProfilesList = IpcResponse<'ai.profiles.list'>;
interface AiLoaded {
  card: ClaudeCard | null;
  status: AiState;
  profiles: AiProfilesList;
}
const SOURCE_LABEL: Record<string, string> = { settings: 'chosen in Settings', install: 'install location', ide: 'IDE extension', path: 'PATH' };
const CLAUDE_SHARING = "Documents, release notes and source are sent to Anthropic through Claude Code; your Claude account's own data settings apply.";

/** The Claude Code card first, then the active profile's status (it reuses that check) and the profiles. */
async function loadAi(card: () => Promise<ClaudeCard | null>): Promise<AiLoaded> {
  const c = await card();
  const [status, profiles] = await Promise.all([invoke('ai.status', { refresh: false }), invoke('ai.profiles.list', {})]);
  return { card: c, status, profiles };
}

// AI providers (F1-06a; Universal AI UA-10, minimal until UA-12): the active profile's status, the Claude
// Code card (found, supported version, signed in, G-16) and its data-sharing acceptance (G3r M7).
function AiPanel() {
  const [card, setCard] = useState<ClaudeCard | null>(null);
  const [status, setStatus] = useState<AiState | null>(null);
  const [profiles, setProfiles] = useState<AiProfilesList | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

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
  const switchToClaude = (id: string, accepted: boolean) =>
    change(async () => {
      if (!accepted) {
        const a = await invoke('ai.profiles.acceptPrivacy', { id });
        if (!a.ok) return a.errors;
      }
      const r = await invoke('ai.profiles.activate', { id });
      return r.ok ? [] : r.errors;
    });
  const reset = () =>
    change(async () => {
      await invoke('ai.profiles.reset', {});
      setConfirmReset(false);
      return [];
    });

  const claude = profiles?.state === 'ok' ? (profiles.profiles.find((p) => p.kind === 'claude-code') ?? null) : null;
  const other = status?.profile && status.profile.kind !== 'claude-code' ? status.profile : null;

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
          <p className={`ai-state ${status.ready ? 'ok-text' : 'error'}`} data-testid="ai-state">
            {status.ready && status.profile ? `AI is ready (${status.profile.name}).` : 'AI is off.'}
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
          {!claude.active && (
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
    </section>
  );
}

type Excludes = IpcResponse<'source.excludes'>;
const errText = (e: unknown) => String(e instanceof Error ? e.message : e);
const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);

function SourceExcludesPanel() {
  const [cur, setCur] = useState<Excludes | null>(null);
  const [text, setText] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(
    () =>
      invoke('source.excludes', {}).then(
        (x) => {
          setCur(x);
          setText(x.patterns.join('\n'));
          setConflict(false);
          setErrors([]);
        },
        (e: unknown) => setErrors([errText(e)]),
      ),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const dirty = !!cur && lines(text).join('\n') !== cur.patterns.join('\n');
  const local = excludeListProblems(lines(text));

  async function save() {
    if (!cur) return;
    setNotice(null);
    setSaving(true);
    try {
      const r = await invoke('source.saveExcludes', { patterns: lines(text), expectedHash: cur.hash });
      if (r.ok) {
        await load();
        setNotice('Saved. Each project applies the list at its next pull.');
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
    <section className="panel" aria-label="Excluded source files" data-testid="excludes">
      <div className="doc-head">
        <h2>Source code: excluded files</h2>
      </div>
      <p className="muted small-text">
        Files matching these patterns are never written to a project's <span className="mono">source/</span> copy, so AI jobs cannot read them. One pattern per line: a name such as{' '}
        <span className="mono">.env*</span> matches in every folder, <span className="mono">config/prod.yml</span> is relative to the repository root, a trailing <span className="mono">/</span> means a folder.
      </p>
      {cur && (
        <>
          <p className="small-text">
            Always excluded (agent configuration):{' '}
            {cur.fixed.map((p) => (
              <span key={p} className="chip mono" data-testid="excludes-fixed">{p}</span>
            ))}
          </p>
          <textarea
            className="mono excludes-text"
            rows={Math.min(18, Math.max(6, lines(text).length + 2))}
            value={text}
            spellCheck={false}
            aria-label="Excluded file patterns"
            onChange={(e) => {
              setText(e.target.value);
              setNotice(null);
              setErrors([]);
            }}
            data-testid="excludes-text"
          />
          {local.length > 0 && (
            <ul className="error small-text" data-testid="excludes-problems">
              {local.map((m) => <li key={m}>{m}</li>)}
            </ul>
          )}
          {errors.length > 0 && (
            <div className="error small-text" role="alert" data-testid="excludes-error">
              {errors.map((m) => <p key={m}>{m}</p>)}
              {conflict && <button className="ghost small" onClick={() => void load()}>Reload</button>}
            </div>
          )}
          {notice && <p className="small-text ok-text" data-testid="excludes-notice">{notice}</p>}
          <div className="row-actions excludes-actions">
            <button className="small" onClick={() => void save()} disabled={!dirty || saving || local.length > 0} data-testid="excludes-save">
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button className="ghost small" onClick={() => setText(cur.defaults.join('\n'))} disabled={text === cur.defaults.join('\n')} data-testid="excludes-defaults">
              Reset to defaults
            </button>
            {dirty && <button className="ghost small" onClick={() => setText(cur.patterns.join('\n'))}>Undo changes</button>}
          </div>
        </>
      )}
      {!cur && errors.length > 0 && <p className="error" role="alert">{errors[0]}</p>}
    </section>
  );
}
