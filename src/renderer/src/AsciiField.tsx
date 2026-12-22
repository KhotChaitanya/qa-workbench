import { useEffect, useRef } from 'react';
import { gradient, paletteAt } from './palette';

// Animated ASCII field behind the app: block glyphs whose density follows slow drifting waves plus a
// centre ripple, coloured along the rotating three-colour palette (palette.ts), with occasional
// "data" sparkles in the palette's last colour. Drawn on one canvas.
// - ~20 fps, paused while the window is hidden, one still frame when the OS asks for reduced motion.
// - Only cells above a threshold are drawn, bucketed by colour step and alpha, so a frame needs only a
//   few dozen fillStyle changes.

const RAMP = [' ', '·', '∙', ':', '∴', '░', '▒', '▓', '█'];
const SPARKS = '01<>/{}[]#$%'.split('');
const CELL_W = 14;
const CELL_H = 18;
const FRAME_MS = 50;
const COLOR_STEPS = 8;

function field(x: number, y: number, t: number, cx: number, cy: number): number {
  const a = Math.sin(x * 0.075 + t * 0.6) + Math.sin(y * 0.11 - t * 0.45);
  const b = Math.sin((x - y) * 0.05 + t * 0.35);
  const c = Math.sin(Math.hypot(x - cx, (y - cy) * 1.6) * 0.12 - t * 0.9);
  return (a * 0.5 + b + c * 0.6 + 2.1) / 4.2; // ~0..1
}

export function AsciiField({ className, intensity = 1 }: { className?: string; intensity?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    let cols = 0;
    let rows = 0;
    let seeds = new Float32Array(0);
    let raf = 0;
    let last = 0;
    const start = performance.now();

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const { width, height } = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = '12px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
      ctx.textBaseline = 'top';
      cols = Math.ceil(width / CELL_W);
      rows = Math.ceil(height / CELL_H);
      seeds = new Float32Array(cols * rows);
      for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
    };

    const draw = (now: number) => {
      const t = (now - start) / 1000;
      const pal = paletteAt(now);
      const steps = Array.from({ length: COLOR_STEPS }, (_, i) => gradient(pal, i / (COLOR_STEPS - 1)).map(Math.round).join(','));
      const spark = pal[2].map(Math.round).join(',');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const buckets = new Map<string, { x: number; y: number; ch: string }[]>();
      const add = (key: string, x: number, y: number, ch: string) => {
        let list = buckets.get(key);
        if (!list) buckets.set(key, (list = []));
        list.push({ x, y, ch });
      };
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const seed = seeds[y * cols + x] ?? 0;
          const px = x * CELL_W;
          const py = y * CELL_H;
          // Sparkles: a few cells flash a data glyph on their own phase.
          if (seed > 0.988 && Math.sin(t * (1.2 + seed * 2.5) + seed * 60) > 0.7) {
            add(`${spark},${Math.min(1, 0.85 * intensity).toFixed(1)}`, px, py, SPARKS[Math.floor(seed * 1e4) % SPARKS.length] ?? '#');
            continue;
          }
          const v = field(x, y, t, cols / 2, rows * 0.45) + (seed - 0.5) * 0.18;
          if (v < 0.4) continue;
          const level = Math.min(RAMP.length - 1, 1 + Math.floor(((v - 0.4) / 0.6) * (RAMP.length - 1)));
          const ch = RAMP[level] ?? '·';
          // Colour runs along the gradient with position and time, so bands of colour drift through.
          const g = (Math.sin(x * 0.04 + y * 0.03 + t * 0.25) + 1) / 2;
          const step = Math.min(COLOR_STEPS - 1, Math.floor(g * COLOR_STEPS));
          const alpha = Math.min(0.9, (0.1 + (v - 0.4) * 1.1) * intensity);
          add(`${steps[step]},${(Math.round(alpha * 10) / 10).toFixed(1)}`, px, py, ch);
        }
      }
      for (const [key, list] of buckets) {
        ctx.fillStyle = `rgba(${key})`;
        for (const c of list) ctx.fillText(c.ch, c.x, c.y);
      }
    };

    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (document.hidden || now - last < FRAME_MS) return;
      last = now;
      draw(now);
    };

    const startLoop = () => {
      cancelAnimationFrame(raf);
      if (reduce.matches) draw(start + 4000);
      else raf = requestAnimationFrame(loop);
    };

    resize();
    startLoop();
    const ro = new ResizeObserver(() => {
      resize();
      if (reduce.matches) draw(start + 4000);
    });
    ro.observe(canvas);
    reduce.addEventListener('change', startLoop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      reduce.removeEventListener('change', startLoop);
    };
  }, [intensity]);

  return <canvas ref={ref} className={className} aria-hidden="true" />;
}
