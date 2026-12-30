// Review of release proposals (F2-03b, FRS FR-03 US-RN-02 AC1/AC3, §3.6; design §3.4).
// - view: the proposal's file, its integrity (the files still hash to the contentHash the AI job
//   recorded), and the version currently approved in the release folder, if any.
// - decide: one journaled approval (ApprovalService), built inside the project queue:
//   approve -> the file is placed in the release folder (delta.yaml / test-impact.md), the proposal
//             becomes `approved`, every other pending or approved proposal of that kind for the release
//             becomes `superseded`, and the release's `review` becomes `approved`;
//   reject  -> only the proposal becomes `rejected`.
//   The hash the approver saw is checked against the proposal inside the queue ("changed since proposal").
// - The approver is the QA identity from Settings (FRS §2: single local user, self-asserted).
// - view also carries the fallback warning of the proposal's AI job, when turns were answered by a
//   provider fallback model (ai-answers.json on this machine; Universal AI §3.4d, UA-12).
import { randomUUID } from 'node:crypto';
import { stringify as stringifyYaml } from 'yaml';
import type { FileStore } from '../fileStore';
import { ApprovalRefused, type ApprovalFileInput, type ApplyResult, type ApprovalService } from '../approvals/approvalService';
import { ConflictError, currentHash } from '../approvals/projectQueue';
import { fallbackWarning, type AiAnswers } from '../ai/aiAnswers';
import { contentHash, PROPOSAL_FILE, type ProposalType } from '../ai/proposals';
import type { DataOf } from '../schemas';
import { locationOf } from './releaseNotes';
import { releaseRef, type ReleaseAiKind } from './releaseAi';

const KIND: Record<ReleaseAiKind, { type: ProposalType & ('release-delta' | 'test-impact'); file: string; maxBytes: number }> = {
  delta: { type: 'release-delta', file: 'delta.yaml', maxBytes: 1024 * 1024 },
  impact: { type: 'test-impact', file: 'test-impact.md', maxBytes: 200 * 1024 },
};
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MANIFEST = 'release-notes/manifest.yaml';

export class ReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewError';
  }
}

export interface ReviewView {
  id: string;
  kind: ReleaseAiKind;
  releaseId: string;
  releaseLabel: string;
  createdAt: string;
  status: DataOf<'proposal'>['status'];
  contentHash: string;
  file: string;
  text: string;
  /** false when the proposal's files no longer hash to its contentHash (changed after the job). */
  intact: boolean;
  /** The version in the release folder now, or null. */
  approvedText: string | null;
  /** Turns of the proposal's AI job answered by a provider fallback model (recorded on this machine only, §3.4d), or null. */
  fallback: { turns: number; fallbackTurns: number; warning: string } | null;
}

export interface DecideRequest {
  kind: ReleaseAiKind;
  proposalId: string;
  /** The hash shown to the approver (from view). */
  contentHash: string;
  decision: 'approved' | 'rejected';
  note?: string;
}

export type DecideResult = { ok: true } | { ok: false; conflict: true } | { ok: false; conflict: false; error: string };

type Release = DataOf<'releaseManifest'>['releases'][number];

export class ReleaseReview {
  constructor(
    private readonly store: () => FileStore,
    private readonly approvals: Pick<ApprovalService, 'apply'>,
    /** The QA identity's name, or null when Settings has none. */
    private readonly approver: () => Promise<string | null>,
    private readonly o: {
      newId?: () => string;
      /** Fallback answers per proposal (ai-answers.json, UA-12); without it no fallback warning is shown. */
      answers?: Pick<AiAnswers, 'get'>;
    } = {},
  ) {}

  private newId(): string {
    return (this.o.newId ?? randomUUID)();
  }

  async view(slug: string, kind: ReleaseAiKind, proposalId: string): Promise<ReviewView> {
    const store = this.store();
    const p = await this.proposal(store, slug, kind, proposalId);
    const { text, intact } = await this.content(store, slug, kind, p);
    const r = await this.releaseOf(store, slug, p);
    const approvedText = await store.readText(this.target(slug, r, kind)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    // A warning only: an unreadable answers file never blocks the review.
    const fb = (await this.o.answers?.get(p.id).catch(() => null)) ?? null;
    const fallback = fb && fb.fallbackTurns > 0 ? { turns: fb.turns, fallbackTurns: fb.fallbackTurns, warning: fallbackWarning(fb) } : null;
    return { id: p.id, kind, releaseId: r.id, releaseLabel: r.label, createdAt: p.createdAt, status: p.status, contentHash: p.contentHash, file: KIND[kind].file, text, intact, approvedText, fallback };
  }

  async decide(slug: string, req: DecideRequest): Promise<DecideResult> {
    const by = (await this.approver())?.trim();
    if (!by) return { ok: false, conflict: false, error: 'Set your name in Settings (QA identity) before reviewing proposals.' };
    if (!ID_RE.test(req.proposalId)) return { ok: false, conflict: false, error: 'Invalid proposal id.' };
    const k = KIND[req.kind];
    const res: ApplyResult = await this.approvals.apply(slug, {
      approvalId: this.newId(),
      itemType: k.type,
      itemId: req.proposalId,
      contentHash: req.contentHash,
      decision: req.decision,
      by,
      ...(req.note?.trim() ? { note: req.note.trim() } : {}),
      files: () => this.files(slug, req),
    });
    if (res.ok) return { ok: true };
    if ('conflict' in res) return { ok: false, conflict: true };
    return { ok: false, conflict: false, error: res.errors.join('; ') };
  }

  /** Runs inside the project queue: every file of the decision, from the data as it is now. */
  private async files(slug: string, req: DecideRequest): Promise<ApprovalFileInput[]> {
    const store = this.store();
    const k = KIND[req.kind];
    const refuse = (m: string) => new ApprovalRefused(m);
    const p = await this.proposal(store, slug, req.kind, req.proposalId).catch((e: unknown) => {
      throw e instanceof ReviewError ? refuse(e.message) : e;
    });
    const pRel = `proposals/${k.type}/${p.id}/${PROPOSAL_FILE}`;
    if (p.status !== 'pending-approval') throw refuse(`This proposal was already ${p.status}.`);
    // The hash the approver saw must still be the proposal's ("changed since proposal", FRS §3.6).
    if (p.contentHash !== req.contentHash) throw new ConflictError(pRel, req.contentHash, p.contentHash);
    const statusFile = async (q: DataOf<'proposal'>, status: DataOf<'proposal'>['status']): Promise<ApprovalFileInput> => {
      const rel = `proposals/${k.type}/${q.id}/${PROPOSAL_FILE}`;
      return { to: rel, text: `${JSON.stringify({ ...q, status }, null, 2)}\n`, expectedHash: await currentHash(store, store.projectPath(slug, ...rel.split('/'))) };
    };
    if (req.decision === 'rejected') return [await statusFile(p, 'rejected')];

    const { text, intact } = await this.content(store, slug, req.kind, p).catch((e: unknown) => {
      throw e instanceof ReviewError ? refuse(e.message) : e;
    });
    if (!intact) throw refuse(`The proposal's files were changed after the AI job wrote them; it cannot be approved. Reject it and run the job again.`);
    const manifestFull = store.projectPath(slug, ...MANIFEST.split('/'));
    const manifest = await store.readData('releaseManifest', manifestFull).catch((e: unknown) => {
      throw refuse(`${MANIFEST} cannot be read (${(e as Error).message}).`);
    });
    const r = this.findRelease(manifest.releases, p);
    if (!r) throw refuse('The release this proposal is for is no longer in the manifest.');
    const target = this.target(slug, r, req.kind);
    if (req.kind === 'impact' && !(await store.exists(this.target(slug, r, 'delta')))) throw refuse(`"${r.label}" has no approved changes (delta.yaml) any more.`);

    const files: ApprovalFileInput[] = [
      { to: target.slice(`apps/${slug}/`.length), text, expectedHash: await currentHash(store, target) },
      await statusFile(p, 'approved'),
    ];
    // Older (and other pending) proposals of this kind for the release: superseded by this approval.
    for (const id of await store.listDirs(store.projectPath(slug, 'proposals', k.type))) {
      if (id === p.id || !ID_RE.test(id)) continue;
      const q = await store.readData('proposal', store.projectPath(slug, 'proposals', k.type, id, PROPOSAL_FILE)).catch(() => null);
      if (!q || q.id !== id || q.type !== k.type || (q.inputs ?? [])[0] !== releaseRef(r.id)) continue;
      if (q.status === 'pending-approval' || q.status === 'approved') files.push(await statusFile(q, 'superseded'));
    }
    if (r.review !== 'approved') {
      const next = { ...manifest, releases: manifest.releases.map((x) => (x.id === r.id ? { ...x, review: 'approved' as const } : x)) };
      files.push({ to: MANIFEST, text: stringifyYaml(next, { lineWidth: 0 }), expectedHash: await currentHash(store, manifestFull) });
    }
    return files;
  }

  // ---------- helpers ----------

  private async proposal(store: FileStore, slug: string, kind: ReleaseAiKind, id: string): Promise<DataOf<'proposal'>> {
    if (!ID_RE.test(id)) throw new ReviewError('Invalid proposal id.');
    const k = KIND[kind];
    const p = await store.readData('proposal', store.projectPath(slug, 'proposals', k.type, id, PROPOSAL_FILE)).catch((e: NodeJS.ErrnoException) => {
      throw new ReviewError(e.code === 'ENOENT' ? 'No such proposal.' : `The proposal cannot be read (${e.message}).`);
    });
    if (p.id !== id || p.type !== k.type) throw new ReviewError('The proposal record does not match its folder.');
    if (p.files.length !== 1 || p.files[0] !== k.file) throw new ReviewError(`The proposal should hold exactly ${k.file}.`);
    return p;
  }

  /** The proposal's file and whether the files still match its contentHash. */
  private async content(store: FileStore, slug: string, kind: ReleaseAiKind, p: DataOf<'proposal'>): Promise<{ text: string; intact: boolean }> {
    const k = KIND[kind];
    const bytes = await store.readBytes(store.projectPath(slug, 'proposals', k.type, p.id, k.file), k.maxBytes).catch((e: Error) => {
      throw new ReviewError(`${k.file} of the proposal cannot be read (${e.message}).`);
    });
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new ReviewError(`${k.file} of the proposal is not UTF-8 text.`);
    }
    return { text, intact: contentHash([{ path: k.file, bytes }]) === p.contentHash };
  }

  private async releaseOf(store: FileStore, slug: string, p: DataOf<'proposal'>): Promise<Release> {
    const m = await store.readData('releaseManifest', store.projectPath(slug, ...MANIFEST.split('/'))).catch((e: Error) => {
      throw new ReviewError(`${MANIFEST} cannot be read (${e.message}).`);
    });
    const r = this.findRelease(m.releases, p);
    if (!r) throw new ReviewError('The release this proposal is for is no longer in the manifest.');
    return r;
  }

  private findRelease(releases: Release[], p: DataOf<'proposal'>): Release | undefined {
    const ref = (p.inputs ?? [])[0];
    return releases.find((x) => releaseRef(x.id) === ref);
  }

  /** Data-root relative path of the approved file in the release folder. */
  private target(slug: string, r: Release, kind: ReleaseAiKind): string {
    return this.store().projectPath(slug, ...locationOf(r).split('/'), KIND[kind].file);
  }
}
