// Settings form for workbench.yaml (F1-06b, FRS FR-17 AC3): QA identity, run defaults, retention, and
// the global production lists (BR-01). Saved through updateWorkbench (one queue, hash check, schema).
// Blocked domains are stored in the guard's canonical form (guardRules.parseEntry: lower case, IDNA,
// optional "*."), so what the QA sees is exactly what the guard matches.
import { ConflictError } from '../approvals/projectQueue';
import type { FileStore } from '../fileStore';
import { parseEntry } from '../guard/guardRules';
import type { DataOf } from '../schemas';
import { readWorkbench, updateWorkbench, WorkbenchInvalid } from './workbenchFile';

export interface WorkbenchForm {
  qaIdentity: DataOf<'workbench'>['qaIdentity'];
  preferences: DataOf<'workbench'>['preferences'];
  blockedDomains: string[];
  blockedPackages: string[];
}

export type SaveResult = { ok: true; hash: string | null; form: WorkbenchForm } | { ok: false; conflict: boolean; errors: string[] };

const LABELS: [RegExp, string][] = [
  [/^\/qaIdentity\/name/, 'Name'],
  [/^\/qaIdentity\/code/, 'Short code (2–8 letters or digits)'],
  [/^\/preferences\/runMode/, 'Default run mode'],
  [/^\/preferences\/slowMoMs/, 'Slow motion (0–1000 ms)'],
  [/^\/preferences\/otpTimeoutSec/, 'OTP timeout (30–1800 s)'],
  [/^\/preferences\/workers/, 'Parallel workers (1–16)'],
  [/^\/preferences\/retries(Fast|Watch)/, 'Retries (0–3)'],
  [/^\/preferences\/retentionRuns/, 'Runs kept per project (5–1000)'],
  [/^\/blockedPackages/, 'Blocked Android packages'],
  [/^\/blockedDomains/, 'Blocked domains'],
];

function label(err: string): string {
  const path = err.split(' ')[0] ?? '';
  const hit = LABELS.find(([re]) => re.test(path));
  return hit ? `${hit[1]}: ${err.slice(path.length + 1)}` : err;
}

function toForm(wb: DataOf<'workbench'>): WorkbenchForm {
  return { qaIdentity: { ...wb.qaIdentity }, preferences: { ...wb.preferences }, blockedDomains: [...wb.blockedDomains], blockedPackages: [...wb.blockedPackages] };
}

const dedupe = (l: string[]) => l.filter((x, i) => l.indexOf(x) === i);

export class WorkbenchSettings {
  constructor(private readonly store: () => FileStore) {}

  async get(): Promise<{ form: WorkbenchForm; hash: string | null }> {
    const { wb, hash } = await readWorkbench(this.store());
    return { form: toForm(wb), hash };
  }

  async save(form: WorkbenchForm, expectedHash: string | null): Promise<SaveResult> {
    const errors: string[] = [];
    const domains: string[] = [];
    form.blockedDomains.forEach((line, i) => {
      const raw = line.trim();
      if (!raw) return; // blank lines are skipped but still counted, so line numbers match the text box
      const e = parseEntry(raw);
      if (!e) errors.push(`Blocked domains: line ${i + 1} "${raw}" is not a host name (e.g. shop.example.com or *.example.com)`);
      else domains.push(`${e.wildcard ? '*.' : ''}${e.host}`);
    });
    const packages = dedupe(form.blockedPackages.map((p) => p.trim()).filter(Boolean));
    const name = form.qaIdentity.name.trim();
    const code = form.qaIdentity.code.trim();
    if (errors.length) return { ok: false, conflict: false, errors };
    try {
      const store = this.store();
      const hash = await updateWorkbench(store, expectedHash, (wb) => ({
        ...wb,
        qaIdentity: { name, code },
        preferences: { ...form.preferences },
        blockedDomains: dedupe(domains),
        blockedPackages: packages,
      }));
      return { ok: true, hash, form: (await this.get()).form };
    } catch (e) {
      if (e instanceof ConflictError) return { ok: false, conflict: true, errors: [e.message] };
      if (e instanceof WorkbenchInvalid) return { ok: false, conflict: false, errors: e.errors.map(label) };
      throw e;
    }
  }
}
