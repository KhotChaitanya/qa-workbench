import { useEffect, useRef, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';
import { LINKS, OPEN_FAILED_TEXT, type LinkTarget } from '../../shared/links';

// About tab (about-tab spec): what QA Workbench is (PRD §1, shortened), its principles, the author and the
// project's links, and the Version facts moved here from Settings (FR-17 AC4). Links open through the main
// process (app.openLink): the screen sends a key from links.ts, never an address.

const ENABLES: readonly (readonly [string, string])[] = [
  ['Universal onboarding', 'add any app through the Config tab; no framework code change.'],
  ['One source of truth per project', 'versioned documents, one file per test case, and traceability from requirement to test case, script, run result and bug.'],
  ['Human-in-control AI', 'the AI proposes; you approve before anything becomes a test, an account or a Jira bug.'],
  ['Watchable automation', 'slow motion, step highlights, trace and video.'],
  ['Works without AI', 'configuration, runs, evidence, the dashboard and manual test cases.'],
];

const PRINCIPLES: readonly (readonly [string, string])[] = [
  ['P1', 'Black-box only: test what a user can see and do on staging.'],
  ['P2', 'Application source code is read-only knowledge; QA Workbench never changes it.'],
  ['P3', 'Staging only; a guard blocks production domains.'],
  ['P4', 'The AI writes and maintains tests; it is never needed to run them.'],
  ['P5', 'Nothing AI-written takes effect without your approval.'],
  [
    'P6',
    "Runs on your computer; there is no QA Workbench server. Projects, test cases and results are files in your data folder. Keys and passwords are encrypted with your operating system's secure storage; test-account login sessions are kept in the app's own storage. Data leaves your computer only for services you set up: the staging apps under test, your test inbox service (if used), your Jira (bugs you approve, with their evidence), your git server (source pulls) and the AI provider you accepted (what each AI task needs). If you choose Claude Code, it also sends its own usage and error reports, as its data settings describe. The app also downloads its test runtime from npm and Playwright.",
  ],
];

type Place = 'project' | 'version';

export function AboutPage() {
  const [info, setInfo] = useState<IpcResponse<'app.info'> | null>(null);
  const [infoFailed, setInfoFailed] = useState(false);
  // n: the click that failed; a new key per failure makes screen readers announce a repeated failure again.
  const [failed, setFailed] = useState<{ text: string; place: Place; n: number } | null>(null);
  // Only the latest click's answer is shown: an older answer that arrives late is ignored.
  const lastClick = useRef(0);

  useEffect(() => {
    invoke('app.info', {}).then(setInfo, () => setInfoFailed(true));
  }, []);

  const open = (target: LinkTarget, place: Place) => {
    const n = ++lastClick.current;
    invoke('app.openLink', { target }).then(
      (r) => {
        if (n === lastClick.current) setFailed(r.ok ? null : { text: r.error, place, n });
      },
      () => {
        if (n === lastClick.current) setFailed({ text: OPEN_FAILED_TEXT, place, n });
      },
    );
  };
  const errorLine = (place: Place) =>
    failed?.place === place ? (
      <p key={failed.n} className="error small-text about-open-error" role="alert" data-testid="about-open-error">
        {failed.text}
      </p>
    ) : null;
  const linkButton = (target: LinkTarget) => (
    <button className="link" onClick={() => open(target, 'project')} title={`${LINKS[target].label}: opens in your browser`} data-testid={`about-link-${target}`}>
      {LINKS[target].text}
    </button>
  );

  return (
    <section className="about" aria-label="About" data-testid="about-page">
      <section className="panel" aria-label="QA Workbench" data-testid="about-product">
        <h2>QA Workbench</h2>
        <p className="about-lead">Universal QA automation and AI test intelligence, on your own computer.</p>
        <p className="about-text">
          A desktop app that each QA member installs on their own machine. Pick a project (a web app by its staging URL, or an Android app on a test phone), keep its knowledge current
          (documents, sheets, release notes, read-only source code), design test cases, let an AI agent turn approved cases into automated tests, run them black-box against staging, watch them
          live and review the evidence. When a test fails, the AI drafts a bug; you approve it, then it is filed in Jira.
        </p>
        <p className="warn-text small-text about-status" data-testid="about-status">Early development: some tabs are not built yet.</p>
        <h3 className="panel-title">What it enables</h3>
        <ul className="about-list">
          {ENABLES.map(([name, text]) => (
            <li key={name}>
              <strong>{name}:</strong> {text}
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-label="Principles" data-testid="about-principles">
        <h2>Principles</h2>
        <ol className="about-principles" role="list">
          {PRINCIPLES.map(([id, text]) => (
            <li key={id} data-testid={`about-principle-${id}`}>
              <span className="chip mono">{id}</span>
              <span>{text}</span>
            </li>
          ))}
        </ol>
      </section>

      <section className="panel" aria-label="Author and project" data-testid="about-author">
        <h2>Author and project</h2>
        <p className="about-text" data-testid="about-author-line">
          Designed and built by <strong>Chaitanya Khot</strong>.
        </p>
        <dl className="src-facts about-links">
          <dt>{LINKS.author.label}</dt>
          <dd>{linkButton('author')}</dd>
          <dt>{LINKS.repository.label}</dt>
          <dd>{linkButton('repository')}</dd>
          <dt>Licence</dt>
          <dd data-testid="about-licence">MIT License</dd>
        </dl>
        {errorLine('project')}
      </section>

      <section className="panel" aria-label="Version" data-testid="about">
        <div className="doc-head">
          <h2>Version</h2>
          <button className="ghost small" onClick={() => open('releases', 'version')} data-testid="about-releases">
            {LINKS.releases.label}
          </button>
        </div>
        {info && (
          <dl className="src-facts">
            <dt>QA Workbench</dt>
            <dd data-testid="about-version">
              {info.version}
              {info.packaged ? '' : ' (development build)'}
            </dd>
            <dt>Data format</dt>
            <dd data-testid="about-format">version {info.dataFormat}</dd>
            <dt>Electron</dt>
            <dd>{info.electron}</dd>
            <dt>Platform</dt>
            <dd>{info.platform}</dd>
          </dl>
        )}
        {infoFailed && (
          <p className="muted small-text" data-testid="about-version-missing">
            Version information is not available.
          </p>
        )}
        <p className="muted small-text">The release page opens in your browser; updates are installed by downloading the new release.</p>
        {errorLine('version')}
      </section>
    </section>
  );
}
