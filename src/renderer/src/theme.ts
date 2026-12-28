// Light / dark theme. The QA's choice is kept in this window's localStorage (app:// is a standard,
// secure origin); without a choice the theme follows the system setting, also when it changes.
// The theme is the `data-theme` attribute on <html>; styles.css defines both palettes.

export type Theme = 'light' | 'dark';
const KEY = 'qawb.theme';
const system = window.matchMedia('(prefers-color-scheme: light)');

function saved(): Theme | null {
  try {
    const v = window.localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}

export const currentTheme = (): Theme => saved() ?? (system.matches ? 'light' : 'dark');

const listeners = new Set<(t: Theme) => void>();
function apply(t: Theme): void {
  document.documentElement.dataset['theme'] = t;
  for (const l of listeners) l(t);
}

/** Applies the saved or system theme and follows system changes while nothing is saved. */
export function initTheme(): void {
  apply(currentTheme());
  system.addEventListener('change', () => {
    if (!saved()) apply(currentTheme());
  });
}

export function setTheme(t: Theme): void {
  try {
    window.localStorage.setItem(KEY, t);
  } catch {
    // storage unavailable: the theme still changes for this session
  }
  apply(t);
}

export function onTheme(l: (t: Theme) => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
