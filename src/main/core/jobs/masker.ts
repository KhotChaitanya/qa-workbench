// Log masking (C-06c, FR-16 AC5, FRS §23 "secrets and OTPs masked"). Every value added is replaced
// with *** in job log lines, errors and events: plain, URL-encoded and JSON-escaped forms. Header
// credentials (Authorization: Bearer/Basic) are masked by pattern even when the value is unknown.
const MIN_LENGTH = 3; // shorter values would shred ordinary log text and are not plausible secrets

const PATTERNS: [RegExp, string][] = [
  [/\b(authorization\s*[:=]\s*"?(?:bearer|basic|token)\s+)[^\s",]+/gi, '$1***'],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***'],
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class Masker {
  private readonly values = new Set<string>();
  private re: RegExp | null = null;

  constructor(initial: Iterable<string> = []) {
    for (const v of initial) this.add(v);
  }

  add(value: string | null | undefined): void {
    if (!value || value.length < MIN_LENGTH) return;
    const forms = [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)];
    let changed = false;
    for (const f of forms) {
      if (f.length >= MIN_LENGTH && !this.values.has(f)) {
        this.values.add(f);
        changed = true;
      }
    }
    if (changed) this.re = null;
  }

  mask(text: string): string {
    let out = text;
    if (this.values.size > 0) {
      // Longest first, so a value containing another is masked whole.
      this.re ??= new RegExp([...this.values].sort((a, b) => b.length - a.length).map(escapeRe).join('|'), 'g');
      out = out.replace(this.re, '***');
    }
    for (const [re, sub] of PATTERNS) out = out.replace(re, sub);
    return out;
  }
}
