// Rotating colour palettes for the ASCII background and the UI accents (idea adapted from the
// MIT-licensed figma-mcp-unified SciFiBanner; palettes and code are our own).
// One clock for the whole renderer: every ~9 s the next palette blends in over ~2.5 s. The current
// three colours are read by the canvas each frame and pushed to CSS variables (--accent-1..3, --accent)
// so focus rings, the status dot and the card edge follow the same colours.

export type Rgb = [number, number, number];

export const PALETTES: { name: string; colors: [string, string, string] }[] = [
  { name: 'aurora', colors: ['#60a5fa', '#a78bfa', '#f0abfc'] },
  { name: 'plasma', colors: ['#f43f5e', '#a855f7', '#3b82f6'] },
  { name: 'synthwave', colors: ['#f472b6', '#fb923c', '#facc15'] },
  { name: 'ice', colors: ['#818cf8', '#38bdf8', '#e0f2fe'] },
  { name: 'nebula', colors: ['#e879f9', '#6366f1', '#22d3ee'] },
  { name: 'ember', colors: ['#ef4444', '#f97316', '#fde047'] },
];

const HOLD_MS = 9000;
const BLEND_MS = 2500;

const hex = (h: string): Rgb => {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const RGB = PALETTES.map((p) => p.colors.map(hex) as [Rgb, Rgb, Rgb]);
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const ease = (t: number) => t * t * (3 - 2 * t);

const epoch = performance.now();
const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The three palette colours at time `now` (ms, performance clock). */
export function paletteAt(now: number): [Rgb, Rgb, Rgb] {
  if (reduced()) return RGB[0]!;
  const cycle = HOLD_MS + BLEND_MS;
  const k = Math.floor((now - epoch) / cycle);
  const inCycle = (now - epoch) % cycle;
  const from = RGB[k % RGB.length]!;
  const to = RGB[(k + 1) % RGB.length]!;
  const t = inCycle < HOLD_MS ? 0 : ease((inCycle - HOLD_MS) / BLEND_MS);
  return [mix(from[0], to[0], t), mix(from[1], to[1], t), mix(from[2], to[2], t)];
}

/** Colour along the palette's gradient, t in 0..1 (a -> b -> c). */
export function gradient(p: [Rgb, Rgb, Rgb], t: number): Rgb {
  return t < 0.5 ? mix(p[0], p[1], t * 2) : mix(p[1], p[2], (t - 0.5) * 2);
}

const css = (c: Rgb) => `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;
const cssA = (c: Rgb, a: number) => `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${a})`;

let started = false;
/** Keep the CSS accent variables in step with the palette (about 10 updates a second). */
export function startAccentSync(): void {
  if (started) return;
  started = true;
  const root = document.documentElement.style;
  const apply = () => {
    const light = document.documentElement.dataset['theme'] === 'light';
    // On a light background the pastel colours are darkened for contrast.
    const [a, b, c] = paletteAt(performance.now()).map((x) => (light ? mix(x, [0, 0, 0], 0.32) : x)) as [Rgb, Rgb, Rgb];
    root.setProperty('--accent-1', css(a));
    root.setProperty('--accent-2', css(b));
    root.setProperty('--accent-3', css(c));
    root.setProperty('--accent', css(a));
    root.setProperty('--accent-dim', cssA(a, 0.16));
    root.setProperty('--accent-glow', cssA(b, 0.1));
  };
  apply();
  window.setInterval(() => {
    if (!document.hidden) apply();
  }, 100);
}
