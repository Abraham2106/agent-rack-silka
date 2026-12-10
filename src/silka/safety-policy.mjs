import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { supportsSandboxedCodex } from './delegation-bridge.mjs';
import { auditBlocked, taskScopeViolation } from './containment.mjs';
import { DEFAULT_SECRET_DENYLIST, isDeniedPath } from './tasks/denylist.mjs';
import { redactSecrets } from './redact.mjs';

// Sandbox safety policy (§7.10 smallest honest slice): a pure evaluator over
// the isolation that already exists. No new isolation tech lives here — the
// output names, per backend, who actually enforces what:
//   codex-sandbox        Codex's own OS sandbox. Silka's guarantee is only
//                        'template-shape verified' (the imported
//                        supportsSandboxedCodex check); Silka never claims
//                        to enforce the OS sandbox itself.
//   plan-launcher        a verified plan-mode launcher (harness-enforced).
//   codemode-permissions Node's --permission model + sandbox-hook (harness).
//   worktree-only        git worktree separation only; no OS enforcement.
//   none                 nothing enforces the action beyond this check.
// Publish markers (run-followup) are opaque notifications, not content:
// kind 'publish' with markerOnly is allowed without approval, while content
// publishes, merges and spends always require approval (or standing approval
// asserted by trusted host profile config — never by the agent descriptor).

export const SAFETY_KINDS = Object.freeze([
  'delegate', 'send', 'publish', 'merge', 'spend', 'shell', 'file-write',
]);
export const SAFETY_BACKENDS = Object.freeze([
  'codex-sandbox', 'plan-launcher', 'codemode-permissions', 'worktree-only', 'none',
]);
const DEFAULT_SHIM = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'shims', 'agent-shim.mjs');
const fail = (code, message) => Object.assign(new Error(message), { code });

/** Hash a target identifier for storage/telemetry: ids and codes only, never raw targets. */
export function safetyTargetKeyHash(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

function decisionOf(decision, reasons, backend, enforcement, extra = {}) {
  return { decision, reasons, backend, enforcement, ...extra };
}

function templateConfigOf(action, profile) {
  return action.template ?? action.agentConfig ?? action.codexConfig
    ?? profile.template ?? profile.agentConfig ?? profile.codexConfig ?? null;
}

function mentionsDangerFullAccess(action, profile, template) {
  const fields = [action.access, action.accessMode, action.executionPolicy, profile.access, profile.executionPolicy];
  if (fields.some((value) => typeof value === 'string' && value.toLowerCase().includes('danger-full-access'))) return true;
  const args = Array.isArray(template?.args) ? template.args.join(' ') : '';
  return /danger-full-access/.test(args);
}

/**
 * Pure policy evaluation. `action` is the host-built descriptor
 * ({kind, agent, access?, workspace?, target?, targetPath?, markerOnly?,
 * ownTaskId?, method?, methodArgs?, template?/agentConfig?, shim?,
 * planLauncherVerified?, hasStandingApproval?}); `profile` is trusted host
 * config ({template?, shim?, secretDenylist?, planLauncherVerified?,
 * acceptUnsandboxedAgentWorkspaceWriteRisk?, hasStandingApproval?}).
 * The unsandboxed-write risk acceptance is read from the profile only: a
 * descriptor can never self-grant it. A standing approval likewise must be
 * asserted by the host (profile, or the host-built dispatch descriptor —
 * delegation descriptors are built by Silka code, never by the agent);
 * this slice issues no standing approvals itself (see persistent-runs).
 */
export function evaluateSafetyPolicy(action = {}, profile = {}) {
  action = action && typeof action === 'object' ? action : {};
  profile = profile && typeof profile === 'object' ? profile : {};
  const kind = typeof action?.kind === 'string' ? action.kind : '';
  const agent = typeof action?.agent === 'string' ? action.agent.toLowerCase() : '';
  const template = templateConfigOf(action ?? {}, profile ?? {});
  const shim = action?.shim ?? profile?.shim ?? DEFAULT_SHIM;

  if (mentionsDangerFullAccess(action ?? {}, profile ?? {}, template)) {
    return decisionOf('deny', ['danger-full-access'], 'none', 'silka-check');
  }

  const patterns = Array.isArray(profile?.secretDenylist) ? profile.secretDenylist : DEFAULT_SECRET_DENYLIST;
  const paths = [action?.targetPath, action?.path,
    ...(Array.isArray(action?.targetPaths) ? action.targetPaths : [])]
    .filter((value) => typeof value === 'string' && value);
  if (paths.some((entry) => isDeniedPath(entry, patterns, { homeDir: profile?.homeDir ?? action?.homeDir }))) {
    return decisionOf('deny', ['secret-path-denied'], 'none', 'silka-check');
  }

  const scope = action?.scopeCheck && typeof action.scopeCheck === 'object' ? action.scopeCheck : null;
  const ownTaskId = action?.ownTaskId ?? scope?.ownTaskId ?? '';
  if (ownTaskId) {
    const method = action?.method ?? scope?.method;
    const methodArgs = action?.methodArgs ?? scope?.args ?? [];
    const violation = method
      ? taskScopeViolation(method, methodArgs, ownTaskId)
      : (action?.targetTaskId ? taskScopeViolation('card', [action.targetTaskId], ownTaskId) : null);
    if (violation) return decisionOf('deny', ['cross-task-access-denied'], 'none', 'silka-check');
  }

  if (!SAFETY_KINDS.includes(kind)) {
    return decisionOf('deny', ['unknown-action-kind'], 'none', 'silka-check');
  }

  const standingApproval = profile?.hasStandingApproval === true || profile?.standingApproval === true
    || action?.hasStandingApproval === true;

  if (kind === 'publish' && action?.markerOnly === true) {
    return decisionOf('allow', ['publish-marker-only'], 'none', 'none');
  }
  if (kind === 'publish' || kind === 'merge' || kind === 'spend') {
    if (standingApproval) {
      return decisionOf('allow', ['standing-approval', 'human-approval-required-satisfied'], 'none', 'silka-check');
    }
    return decisionOf('approve-required',
      ['human-approval-required', kind === 'publish' ? 'publish-content' : 'high-risk-kind'],
      'none', 'silka-check');
  }

  if (agent === 'codemode' || action?.backendHint === 'codemode-permissions' || action?.backend === 'codemode-permissions') {
    return decisionOf('allow', ['codemode-permissions'], 'codemode-permissions', 'harness');
  }

  const rawAccess = action?.access ?? action?.accessMode ?? profile?.access;
  const access = rawAccess === 'plan' ? 'read-only' : rawAccess;
  if (access !== undefined && access !== 'read-only' && access !== 'workspace-write') {
    return decisionOf('deny', ['unknown-access-mode'], 'none', 'silka-check');
  }
  const effectiveAccess = access ?? (kind === 'delegate' || kind === 'send' ? 'read-only' : 'workspace-write');

  if (agent === 'codex') {
    let verified = null;
    if (template) verified = supportsSandboxedCodex(template, shim);
    else if (typeof action?.templateVerified === 'boolean') verified = action.templateVerified;
    else if (typeof profile?.templateVerified === 'boolean') verified = profile.templateVerified;
    if (effectiveAccess === 'workspace-write') {
      if (verified === true) {
        return decisionOf('allow', ['sandboxed-codex-template-eligible', 'workspace-write'],
          'codex-sandbox', 'os', { silkaGuarantee: 'template-shape verified' });
      }
      return decisionOf('deny',
        [verified === false ? 'codex-template-not-eligible' : 'codex-template-unverified'],
        'none', 'silka-check');
    }
    if (verified === false) {
      return decisionOf('deny', ['codex-template-not-eligible'], 'none', 'silka-check');
    }
    const extra = verified === true ? { silkaGuarantee: 'template-shape verified' } : {};
    return decisionOf('allow', ['read-only', ...(verified === true ? ['sandboxed-codex-template-eligible'] : [])],
      'codex-sandbox', 'os', extra);
  }

  // Every other backend has no OS sandbox in this slice.
  if (effectiveAccess === 'read-only') {
    if (action?.planLauncherVerified === true || profile?.planLauncherVerified === true) {
      return decisionOf('allow', ['read-only', 'plan-launcher-verified'], 'plan-launcher', 'harness');
    }
    return decisionOf('allow', ['read-only'], 'worktree-only', 'none');
  }
  if (standingApproval) {
    return decisionOf('allow', ['standing-approval', 'unsandboxed-workspace-write'], 'worktree-only', 'none');
  }
  if (profile?.acceptUnsandboxedAgentWorkspaceWriteRisk === true) {
    return decisionOf('allow', ['unsandboxed-write-risk-accepted', 'unsandboxed-workspace-write'], 'worktree-only', 'none');
  }
  return decisionOf('approve-required', ['human-approval-required', 'unsandboxed-workspace-write'], 'worktree-only', 'none');
}

function emitDecision(decision, action, emit) {
  if (typeof emit !== 'function' || emit.enabled === false) return;
  try {
    emit('safety.policy_decision', {
      ...(action?.projectSessionId ? { projectSessionId: String(action.projectSessionId) } : {}),
      ...(action?.runId ? { runId: String(action.runId) } : {}),
      ...(action?.sessionId ? { sessionId: String(action.sessionId) } : {}),
      outcome: decision.decision,
      attributes: {
        actionKind: String(action?.kind ?? ''),
        decision: decision.decision,
        backend: decision.backend,
        enforcement: decision.enforcement,
        reason: decision.reasons.join(','),
      },
    });
  } catch { /* telemetry can never break dispatch */ }
}

function containDecision(decision, action, blocked, now, taskId) {
  if (decision.decision === 'allow' || typeof blocked !== 'function') return;
  const rule = decision.reasons.includes('secret-path-denied') ? 'SEC-17'
    : decision.reasons.includes('cross-task-access-denied') ? 'SEC-16' : 'SAFETY';
  const at = typeof now === 'function' ? new Date(now()) : (now instanceof Date ? now : new Date());
  try {
    blocked({
      taskId: taskId ?? action?.taskId ?? action?.ownTaskId ?? '',
      action: `safety:${String(action?.kind ?? '')}`,
      rule,
      message: redactSecrets(
        `decision=${decision.decision} backend=${decision.backend} enforcement=${decision.enforcement} reasons=${decision.reasons.join(',')}`),
      now: at,
    });
  } catch { /* the audit channel is best-effort, like containment's */ }
}

/**
 * Record one policy decision through the EXISTING channels only: telemetry
 * event safety.policy_decision for every decision, plus containment's
 * auditBlocked (jsonl + manager note) for non-allow outcomes. No second
 * audit store, and no target text — codes and backend labels only.
 */
export function auditSafetyDecision(decision, action = {}, { emit, blocked = auditBlocked, now, taskId } = {}) {
  emitDecision(decision, action, emit);
  containDecision(decision, action, blocked, now, taskId);
  return decision;
}

function safetyError(code, decision, cause) {
  const err = fail(code, code === 'E_POLICY'
    ? `Safety policy denied (${decision.reasons.join(', ')}).`
    : `Safety approval required (${decision.reasons.join(', ')}).`);
  err.safetyReasons = [...decision.reasons];
  err.safetyDecision = decision;
  if (cause) err.cause = cause;
  return err;
}

/**
 * Build the delegation-dispatch guard (the assertVariantSendable pattern):
 * evaluate -> audit -> allow / deny / consume a one-time approval.
 * `consumeApproval` ({projectSessionId, runId, followupId, actionKind,
 * targetKey, participantId}) is supplied by the host bound to the
 * persistent-runs store; without it, approve-required fails closed.
 */
export function createSafetyAssertion({ profile = {}, profileFn, projectSessionId,
  consumeApproval, emit, blocked = auditBlocked, now } = {}) {
  return async function assertSafetyAllowed(descriptor = {}) {
    const resolvedProfile = typeof profileFn === 'function'
      ? (profileFn(descriptor) ?? {})
      : (typeof profile === 'function' ? (profile(descriptor) ?? {}) : profile);
    const action = { ...descriptor, kind: descriptor.kind };
    const decision = evaluateSafetyPolicy(action, resolvedProfile);
    // Telemetry for every decision now; containment audit only when the
    // attempt ends up blocked (an approval consumed below is not a block).
    emitDecision(decision, action, emit);
    if (decision.decision === 'allow') return decision;
    if (decision.decision === 'deny') {
      containDecision(decision, action, blocked, now, descriptor.taskId ?? descriptor.ownTaskId);
      throw safetyError('E_POLICY', decision);
    }
    if (typeof consumeApproval === 'function') {
      let consumed;
      try {
        consumed = await consumeApproval({
          projectSessionId: descriptor.projectSessionId ?? projectSessionId ?? null,
          runId: descriptor.runId ?? null,
          followupId: descriptor.followupId ?? null,
          actionKind: descriptor.kind,
          targetKey: descriptor.targetKey ?? descriptor.target ?? '',
          participantId: descriptor.participantId,
        });
      } catch (err) {
        containDecision(decision, action, blocked, now, descriptor.taskId ?? descriptor.ownTaskId);
        if (err && typeof err === 'object' && !Array.isArray(err.safetyReasons)) {
          err.safetyReasons = [...decision.reasons, String(err.code ?? 'E_APPROVAL_REQUIRED')];
          err.safetyDecision = decision;
        }
        throw err;
      }
      return { ...decision, approvalId: consumed?.approvalId ?? null, approvalConsumed: true };
    }
    containDecision(decision, action, blocked, now, descriptor.taskId ?? descriptor.ownTaskId);
    throw safetyError('E_APPROVAL_REQUIRED', decision);
  };
}
