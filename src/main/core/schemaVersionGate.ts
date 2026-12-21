// SchemaVersionGate (C-04, FR-18 AC4, BR-13, design §4 row 14).
// v1 knows only schemaVersion 1 and has no migrations. A data file with a higher schemaVersion was
// written by a newer app: the file is not validated (its format is unknown here) and the whole data
// folder turns read-only, so this app never mixes its format into newer data. The QA updates the app;
// downgrading means reinstalling the older app, and the data is never touched.
import { SCHEMA_VERSION } from './schemas';

export interface NewerFile {
  relPath: string;
  found: number;
}

export class NewerSchemaError extends Error {
  constructor(readonly relPath: string, readonly found: number, readonly raw: unknown) {
    super(`${relPath} was saved by a newer QA Workbench (data format ${found}; this app supports ${SCHEMA_VERSION}). Update QA Workbench.`);
    this.name = 'NewerSchemaError';
  }
}

export class ReadOnlyError extends Error {
  constructor(readonly relPath: string) {
    super(`Cannot save ${relPath}: the data folder is read-only because it holds data from a newer QA Workbench. Update QA Workbench.`);
    this.name = 'ReadOnlyError';
  }
}

/** schemaVersion of parsed data when it is newer than this app supports, else null. */
export function newerSchemaVersion(data: unknown): number | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const v = (data as Record<string, unknown>)['schemaVersion'];
  return Number.isSafeInteger(v) && (v as number) > SCHEMA_VERSION ? (v as number) : null;
}

export class SchemaVersionGate {
  private readonly newer = new Map<string, number>();

  get readOnly(): boolean {
    return this.newer.size > 0;
  }

  /** Files seen so far that were written by a newer app, in the order found. */
  get newerFiles(): NewerFile[] {
    return [...this.newer].map(([relPath, found]) => ({ relPath, found }));
  }

  report(relPath: string, found: number): void {
    if (!this.newer.has(relPath)) this.newer.set(relPath, found);
  }

  assertWritable(relPath: string): void {
    if (this.readOnly) throw new ReadOnlyError(relPath);
  }

  /** Called when the data folder changes: findings about the old folder no longer apply. */
  reset(): void {
    this.newer.clear();
  }
}
