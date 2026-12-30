// The fixed web addresses the app can open (About tab). No imports: bundled into main and renderer.
// The renderer sends only a key from this list (app.openLink); the main process looks up the address,
// so no address ever comes from the screen.
export const LINKS = {
  author: { label: 'GitHub profile', text: 'github.com/KhotChaitanya', url: 'https://github.com/KhotChaitanya' },
  repository: { label: 'Repository', text: 'github.com/KhotChaitanya/qa-workbench', url: 'https://github.com/KhotChaitanya/qa-workbench' },
  /** "Check for new release" (FR-17 AC4): the latest GitHub Release page; no automatic comparison or install. */
  releases: { label: 'Check for new release', text: 'Latest release on GitHub', url: 'https://github.com/KhotChaitanya/qa-workbench/releases/latest' },
} as const;

export type LinkTarget = keyof typeof LINKS;
export const LINK_TARGETS = Object.keys(LINKS) as [LinkTarget, ...LinkTarget[]];

/** The one error text for every link button: main answers it, the screen shows it for a failed request too. */
export const OPEN_FAILED_TEXT = 'Could not open your browser.';
