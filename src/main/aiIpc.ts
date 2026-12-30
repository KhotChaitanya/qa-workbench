// IPC views of the AI services (UA-10; Universal AI design §3.8, G3r M6). `handle()` returns what a
// handler gives it and the renderer parses it only on its own side, so every `ai.*` response is built
// here field by field: no stored or internal field crosses to the renderer unnoticed. None of them is a
// key: a profile view says only whether a key is stored; the key stays in SecretStore and is decrypted
// for a request inside an AI job.
import type { IpcResponse } from '../shared/ipc';
import { isApi, type Change, type LastTest, type ProfilePreset, type ProfileView, type ProfilesView, type Qualification } from './core/ai/aiProfiles';
import type { AiStatusView } from './core/ai/aiStatus';
import type { ClaudeStatusView } from './core/ai/claudeStatus';
import type { TestRun } from './core/ai/connectionTest';

type ProfilesDto = IpcResponse<'ai.profiles.list'>;
type ProfileDto = Extract<ProfilesDto, { state: 'ok' }>['profiles'][number];

const lastTestDto = (t: LastTest | undefined) => (t ? { at: t.at, ok: t.ok, message: t.message, origin: t.origin ?? null, model: t.model ?? null } : null);
const qualificationDto = (q: Qualification | undefined) => (q ? { at: q.at, model: q.model, evalVersion: q.evalVersion, passed: q.passed, summary: q.summary } : null);

function profileDto(v: ProfileView): ProfileDto {
  const p = v.profile;
  if (!isApi(p)) {
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      active: v.active,
      dataSharingAcceptedAt: p.dataSharingAcceptedAt ?? null,
      dataSharingCarriedOver: p.dataSharingCarriedOver === true,
      lastTest: lastTestDto(p.lastTest),
      qualification: qualificationDto(p.qualification),
    };
  }
  const origin = v.origin ?? new URL(p.baseUrl).origin;
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    active: v.active,
    preset: p.preset,
    baseUrl: p.baseUrl,
    origin,
    model: p.model,
    authHeader: p.authHeader,
    tokenField: p.tokenField ?? null,
    contextTokens: p.contextTokens,
    maxOutputTokens: p.maxOutputTokens,
    reasoningEffort: p.reasoningEffort ?? null,
    requestTimeoutS: p.requestTimeoutS,
    dailyTokenCap: p.dailyTokenCap ?? null,
    privacyAccepted: p.privacyAcceptedOrigin === origin,
    key: v.key,
    keyProblem: v.keyProblem,
    lastTest: lastTestDto(p.lastTest),
    qualification: qualificationDto(p.qualification),
  };
}

export function profilesDto(v: ProfilesView): ProfilesDto {
  return v.state === 'ok' ? { state: 'ok', active: v.active, profiles: v.profiles.map(profileDto) } : { state: 'damaged', problem: v.problem };
}

export function presetsDto(presets: readonly ProfilePreset[], untested: ReadonlySet<string>): IpcResponse<'ai.profiles.presets'> {
  return {
    presets: presets.map((p) => ({
      kind: p.kind,
      id: p.id,
      label: p.label,
      baseUrl: p.baseUrl,
      authHeaders: [...p.authHeaders],
      tokenField: p.tokenField ?? null,
      contextTokens: p.contextTokens,
      maxOutputCap: p.maxOutputCap,
      requestTimeoutS: p.requestTimeoutS,
      effort: p.effort,
      help: p.help,
      models: [...(p.models ?? [])],
      defaultModel: p.defaultModel ?? null,
      untested: untested.has(p.kind),
    })),
  };
}

export function changeDto(c: Change): IpcResponse<'ai.profiles.save'> {
  return c.ok ? { ok: true, view: profilesDto(c.view) } : { ok: false, errors: [...c.errors] };
}

export function testDto(t: TestRun): IpcResponse<'ai.profiles.test'> {
  if (!t.ok) return { ok: false, errors: [...t.errors] };
  const r = t.report;
  const s = r.steps;
  return {
    ok: true,
    report: {
      passed: r.passed,
      message: r.message,
      steps: s && { reachable: s.reachable, authenticated: s.authenticated, modelFound: s.modelFound, toolCalling: s.toolCalling },
      answeredBy: r.answeredBy,
      modelLimits: r.modelLimits && { maxInputTokens: r.modelLimits.maxInputTokens, maxOutputTokens: r.modelLimits.maxOutputTokens },
      durationMs: Math.round(r.durationMs),
    },
    notSaved: t.notSaved,
    view: profilesDto(t.view),
  };
}

export function statusDto(s: AiStatusView): IpcResponse<'ai.status'> {
  return {
    checkedAt: s.checkedAt,
    ready: s.ready,
    profile: s.profile && { id: s.profile.id, name: s.profile.name, kind: s.profile.kind, model: s.profile.model, host: s.profile.host },
    key: s.key,
    blockers: [...s.blockers],
    warnings: [...s.warnings],
    lastQuota: s.lastQuota && { at: s.lastQuota.at, resetsAt: s.lastQuota.resetsAt },
    capReached: s.capReached,
  };
}

export function claudeCodeDto(c: ClaudeStatusView): IpcResponse<'ai.claudeCode.status'> {
  return {
    checkedAt: c.checkedAt,
    binary: c.binary && { path: c.binary.path, source: c.binary.source },
    binaryProblem: c.binaryProblem,
    version: c.version,
    versionState: c.versionState,
    auth: c.auth,
    authMethod: c.authMethod,
    personal: { exists: c.personal.exists, exclusionVerified: c.personal.exclusionVerified, accepted: c.personal.accepted },
    available: c.available,
    blockers: [...c.blockers],
    warnings: [...c.warnings],
    min: c.min,
    maxTested: c.maxTested,
  };
}
