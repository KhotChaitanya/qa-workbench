// Profile-based AI status (UA-09; Universal AI design §2.1, §3.8, G3r M6).
// - Ready rules for an API profile: it is active; the data-sharing text was accepted for its current
//   origin; its key is stored and readable under that origin (or none is needed: loopback); the last
//   Test connection passed for exactly this (origin, model) (G3 m5, B4).
// - A Claude Code profile delegates to ClaudeStatus (binary, version, sign-in, personal instructions)
//   and also needs its data-sharing acceptance (G3r M7).
// - `check()` returns the status and the stored profile from one read, so a job can take its snapshot
//   from the same state it was judged ready on (G3r B2, used by UA-08a).
// - Nothing here returns or logs a key; a failed test's stored message is scrubbed of the profile's key
//   once more before it becomes a blocker (UA-10).
import type { ClaudeStatus, ClaudeStatusView } from './claudeStatus';
import { isApi, keyRef, type AiKind, type AiProfile, type AiProfiles, type KeyState } from './aiProfiles';
import { scrubSecret } from './engine/http';
import type { AiUsageLedger, LastQuota } from './aiUsage';
import type { SecretStore } from '../secrets/secretStore';

export interface AiStatusView {
  checkedAt: string;
  ready: boolean;
  profile: { id: string; name: string; kind: AiKind; model: string | null; host: string | null } | null;
  key: KeyState;
  /** What to fix, first first. Empty when ready. */
  blockers: string[];
  warnings: string[];
  lastQuota: LastQuota | null;
  /** The profile's daily token cap is reached: AI jobs wait until local midnight (UA-12: the top bar shows it). */
  capReached: boolean;
}

export interface AiCheck {
  status: AiStatusView;
  /** The active profile as read for this status (null when none or the file is damaged). */
  profile: AiProfile | null;
  /** For Claude Code: the ClaudeStatus result the status used. */
  claude: ClaudeStatusView | null;
}

export const NO_PROFILE_TEXT = 'No AI provider is active. Choose one in Settings → AI providers.';
/** Kinds without a recorded live exchange yet (G3r M4); shown as a warning only. */
export const UNTESTED_KINDS: ReadonlySet<AiKind> = new Set(['anthropic']);

export class AiStatus {
  constructor(
    private readonly profiles: AiProfiles,
    private readonly secrets: SecretStore,
    private readonly claude: Pick<ClaudeStatus, 'status'>,
    private readonly usage: AiUsageLedger,
    private readonly o: { now?: () => Date } = {},
  ) {}

  async status(refresh = false): Promise<AiStatusView> {
    return (await this.check(refresh)).status;
  }

  async check(refresh = false): Promise<AiCheck> {
    const checkedAt = (this.o.now?.() ?? new Date()).toISOString();
    const base = { checkedAt, lastQuota: null, capReached: false, warnings: [] as string[] };
    const read = await this.profiles.read();
    if (!read.ok) return { status: { ...base, ready: false, profile: null, key: 'not-needed', blockers: [read.problem] }, profile: null, claude: null };
    const p = read.file.profiles.find((x) => x.id === read.file.active);
    if (!p) return { status: { ...base, ready: false, profile: null, key: 'not-needed', blockers: [NO_PROFILE_TEXT] }, profile: null, claude: null };

    const blockers: string[] = [];
    const warnings: string[] = [];
    if (!isApi(p)) {
      const cs = await this.claude.status(refresh);
      if (!p.dataSharingAcceptedAt) blockers.push('Accept that documents, release notes and source are sent to Anthropic through Claude Code (Settings → AI providers).');
      blockers.push(...cs.blockers);
      warnings.push(...cs.warnings);
      return {
        status: { checkedAt, ready: blockers.length === 0, profile: { id: p.id, name: p.name, kind: p.kind, model: null, host: null }, key: 'not-needed', blockers, warnings, lastQuota: null, capReached: false },
        profile: p,
        claude: cs,
      };
    }

    const url = new URL(p.baseUrl);
    const origin = url.origin;
    if (p.privacyAcceptedOrigin !== origin) blockers.push(`Accept that documents, release notes and source are sent to ${origin} (Settings → AI providers).`);
    let key: KeyState = 'not-needed';
    let keyValue: string | null = null;
    if (p.authHeader !== 'none') {
      const r = await this.secrets.get(keyRef(p.id, origin));
      key = r.state;
      if (r.state === 'ok') keyValue = r.value;
      if (r.state === 'missing') blockers.push(`Enter the API key of "${p.name}" in Settings.`);
      if (r.state === 'unreadable') blockers.push(`The stored API key of "${p.name}" cannot be used: ${r.reason}.`);
    }
    const t = p.lastTest;
    const sameTarget = t !== undefined && t.origin === origin && t.model === p.model;
    if (!sameTarget) blockers.push(`Test the connection of "${p.name}" (${p.model} at ${url.host}) in Settings.`);
    else if (!t.ok) blockers.push(`The last connection test of "${p.name}" failed: ${scrubSecret(t.message, keyValue)} Fix it and test again.`);

    if (!(p.qualification?.passed && p.qualification.model === p.model)) {
      warnings.push(`${p.model} has not passed the qualification check; its results may be weak. Every proposal is still validated and needs your approval.`);
    }
    if (UNTESTED_KINDS.has(p.kind)) warnings.push('This provider type has not been tried against the live service yet (untested).');
    const cap = await this.usage.capCheck(p.id, p.dailyTokenCap);
    if (cap.reached) warnings.push(`The daily token cap of "${p.name}" is reached (${cap.used} tokens); AI jobs wait until midnight.`);

    return {
      status: {
        checkedAt,
        ready: blockers.length === 0,
        profile: { id: p.id, name: p.name, kind: p.kind, model: p.model, host: url.host },
        key,
        blockers,
        warnings,
        lastQuota: await this.usage.lastQuota(p.id),
        capReached: cap.reached,
      },
      profile: p,
      claude: null,
    };
  }
}
