// Data-file discovery for the index (C-05). Only the known data-file locations of FRS §3.2 are
// visited: application source, scripts, knowledge, evidence, .jobs and backups are never walked.
// Paths are POSIX-style and relative to the data root, as FileStore expects.
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import type { DataKind } from '../schemas';
import { isValidSlug } from '../../security/policy';

export interface DataFileEntry {
  relPath: string;
  kind: DataKind;
  /** Project slug; null for workbench.yaml. */
  project: string | null;
  mtimeMs: number;
  size: number;
}

type Rule = [RegExp, DataKind];
const SAFE = '[A-Za-z0-9][A-Za-z0-9._-]*';
const SLUG = '[a-z0-9][a-z0-9-]*';
const RULES: Rule[] = [
  [/^workbench\.yaml$/, 'workbench'],
  [new RegExp(`^apps/(${SLUG})/app\\.yaml$`), 'app'],
  [new RegExp(`^apps/(${SLUG})/accounts\\.yaml$`), 'accounts'],
  [new RegExp(`^apps/(${SLUG})/bugs-local\\.yaml$`), 'bugsLocal'],
  [new RegExp(`^apps/(${SLUG})/docs/(?:prd|frs)/manifest\\.yaml$`), 'docManifest'],
  [new RegExp(`^apps/(${SLUG})/sheets/(?:test-cases|bugs)/manifest\\.yaml$`), 'docManifest'],
  [new RegExp(`^apps/(${SLUG})/sheets/(?:test-cases|bugs)/columns\\.yaml$`), 'columns'],
  [new RegExp(`^apps/(${SLUG})/release-notes/manifest\\.yaml$`), 'releaseManifest'],
  [new RegExp(`^apps/(${SLUG})/release-notes/(?!_incoming/)${SAFE}/delta\\.yaml$`), 'delta'],
  [new RegExp(`^apps/(${SLUG})/test-cases/${SAFE}\\.yaml$`), 'testCase'],
  [new RegExp(`^apps/(${SLUG})/proposals/${SAFE}/${SAFE}/proposal\\.json$`), 'proposal'],
  [new RegExp(`^apps/(${SLUG})/\\.approvals/${SAFE}\\.json$`), 'approval'],
  [new RegExp(`^runs/(${SLUG})/${SAFE}/run\\.json$`), 'run'],
];

/** Kind and project of a data file, or null if the path is not a data-file location. */
export function classifyDataFile(relPath: string): { kind: DataKind; project: string | null } | null {
  for (const [re, kind] of RULES) {
    const m = re.exec(relPath);
    if (m) {
      const project = m[1] ?? null;
      if (project !== null && !isValidSlug(project)) return null;
      return { kind, project };
    }
  }
  return null;
}

export type ScanFs = Pick<typeof nodeFs, 'readdir' | 'lstat'>;

/**
 * Every data file in the data folder, or in one project (apps/<slug>/ and runs/<slug>/) when
 * `project` is given. Directories that are symlinks are not followed.
 */
export async function listDataFiles(root: string, project?: string, fs: ScanFs = nodeFs): Promise<DataFileEntry[]> {
  const out: DataFileEntry[] = [];
  const add = async (rel: string): Promise<void> => {
    const c = classifyDataFile(rel);
    if (!c) return;
    try {
      const st = await fs.lstat(path.join(root, ...rel.split('/')));
      if (st.isFile() || st.isSymbolicLink()) out.push({ relPath: rel, kind: c.kind, project: c.project, mtimeMs: st.mtimeMs, size: st.size });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  };
  const dirs = async (rel: string): Promise<string[]> => {
    try {
      const ents = await fs.readdir(path.join(root, ...rel.split('/')), { withFileTypes: true });
      return ents.filter((d) => d.isDirectory()).map((d) => d.name).sort();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      throw e;
    }
  };
  const files = async (rel: string, ext: string): Promise<void> => {
    let ents: { name: string; isDirectory(): boolean }[];
    try {
      ents = await fs.readdir(path.join(root, ...rel.split('/')), { withFileTypes: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw e;
    }
    for (const d of ents.filter((x) => !x.isDirectory() && x.name.endsWith(ext)).sort((a, b) => a.name.localeCompare(b.name))) await add(`${rel}/${d.name}`);
  };

  if (project === undefined) await add('workbench.yaml');
  const slugs = project === undefined ? (await dirs('apps')).filter(isValidSlug) : [project];
  for (const s of slugs) {
    const a = `apps/${s}`;
    for (const f of ['app.yaml', 'accounts.yaml', 'bugs-local.yaml', 'docs/prd/manifest.yaml', 'docs/frs/manifest.yaml', 'release-notes/manifest.yaml']) await add(`${a}/${f}`);
    for (const sheet of ['test-cases', 'bugs']) for (const f of ['manifest.yaml', 'columns.yaml']) await add(`${a}/sheets/${sheet}/${f}`);
    for (const rel of await dirs(`${a}/release-notes`)) if (rel !== '_incoming') await add(`${a}/release-notes/${rel}/delta.yaml`);
    await files(`${a}/test-cases`, '.yaml');
    for (const type of await dirs(`${a}/proposals`)) for (const id of await dirs(`${a}/proposals/${type}`)) await add(`${a}/proposals/${type}/${id}/proposal.json`);
    await files(`${a}/.approvals`, '.json');
  }
  const runSlugs = project === undefined ? (await dirs('runs')).filter(isValidSlug) : [project];
  for (const s of runSlugs) for (const id of await dirs(`runs/${s}`)) await add(`runs/${s}/${id}/run.json`);
  return out;
}
