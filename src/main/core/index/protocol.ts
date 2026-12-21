// Messages between the main process (IndexService) and the index worker (utilityProcess).
import type { FileProblem, IndexStats, SyncSummary } from './indexDb';

export type IndexRequest =
  | { op: 'open'; dbPath: string; dataRoot: string }
  | { op: 'sync'; project?: string }
  | { op: 'stats' }
  | { op: 'problems'; limit?: number }
  | { op: 'projects' }
  | { op: 'testCases'; project: string }
  | { op: 'runs'; project: string; limit?: number }
  | { op: 'close' };

export interface IndexResults {
  open: { rebuilt: boolean };
  sync: SyncSummary;
  stats: IndexStats;
  problems: FileProblem[];
  projects: { slug: string; name: string; platforms: string[] }[];
  testCases: { id: string; title: string; module: string; priority: string; status: string; tags: string[]; requirementRefs: string[] }[];
  runs: { runId: string; status: string; startedAt: string; total: number; passed: number; failed: number; flaky: number }[];
  close: null;
}

export type IndexOp = IndexRequest['op'];
export type RequestOf<O extends IndexOp> = Extract<IndexRequest, { op: O }>;

export type WorkerMessage = { id: number; req: IndexRequest };
export type WorkerReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };
