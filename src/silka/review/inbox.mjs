import { STATES } from '../tasks/states.mjs';
import { readTaskStore } from '../tasks/store.mjs';
import { listPlans } from '../integration/store.mjs';
import { escapeAgentText } from './escape.mjs';

/**
 * @typedef {{ severity?: string, file?: string, motivo?: string, reason?: string, [key: string]: unknown }} ReviewFinding
 * @typedef {{ status?: string, reviewer?: string | null, model?: string | null, reason?: string, findings?: ReviewFinding[], worktreeAlterado?: boolean, sessionId?: string, startedAt?: string, timeoutMs?: number, snapshot?: string, implementer?: string, finishedAt?: string, dropped?: number, [key: string]: unknown }} ReviewRecord
 * @typedef {{ severity: string | undefined, file: string | undefined, motivo: string | undefined }} ReviewSummaryFinding
 * @typedef {{ status: string, sinRevision: boolean, reviewer: string | null, model: string | null, reason: string, findings: ReviewSummaryFinding[], worktreeAlterado: boolean }} ReviewSummary
 * @typedef {{ level: string, reasons: string[], sensitiveFiles: string[], deniedFiles: string[], requiresHuman: boolean | undefined }} RiskDetail
 * @typedef {{ id: string, title: string, state: string | undefined, declared: string, agentSays: string, agentSaysFrom: string, agentNotes: string, evidence: import('../integration/store.mjs').IntegrationEvidenceItem[], verifySource: string, files: string[], filesAll?: string[], outOfScope: string[], verify: { ok: boolean, ref: string | null | undefined }, diff: { added: number, removed: number, summary: string }, openQuestions: string[], routing: unknown, risk: string, riskDetail: RiskDetail, review: ReviewRecord | null, gates: string, version: number | undefined, baseCommit: string | null | undefined, worktreePath: string | null | undefined }} DeliveryCard
 * @typedef {{ notes: string, from: string, openQuestions: string[] }} AgentSaid
 * @typedef {{ id: string, title: string, state: string | undefined, version: number | undefined, risk: string | undefined, gates: string | undefined, declared: string | string[] | undefined, agentSaid: AgentSaid, evidence: import('../integration/store.mjs').IntegrationEvidenceItem[], verifySource: string | undefined, files: string[], outOfScope: string[], diffStats: { added: number, removed: number }, verifyRef: string | null | undefined, review?: ReviewSummary | null, enteredAt: string | undefined, sessionId: string | null, planId?: string, wave?: number }} InboxItem
 */

/** @type {Record<string, number>} */
const RISK_ORDER = { alto: 0, medio: 1, bajo: 2 };

/** @type {Set<string | undefined>} */
const INBOX_STATES = new Set([STATES.READY_FOR_REVIEW, STATES.VERIFICATION_FAILED]);

/**
 * @param {import('../tasks/store.mjs').TaskRecord} task
 * @returns {string | undefined}
 */
function enteredAt(task) {
  const transitions = task.transitions || [];
  for (let i = transitions.length - 1; i >= 0; i -= 1) {
    const t = transitions[i];
    if (t && (t.to === STATES.READY_FOR_REVIEW || t.to === STATES.VERIFICATION_FAILED || t.to === STATES.REPAIRING)) {
      return t.at || task.createdAt;
    }
  }
  return task.createdAt || '';
}

/**
 * review-guardrails: automatic review for the inbox. No review (disabled or never
 * launched) is null; a failure is marked "without automatic review" and does not carry findings.
 * @param {ReviewRecord | null | undefined} review
 * @returns {ReviewSummary | null}
 */
export function reviewSummary(review) {
  if (!review) return null;
  const status = review.status || 'desconocida';
  const findings = (review.findings || []).map((f) => ({ severity: f.severity, file: f.file, motivo: f.motivo }));
  return {
    status,
    sinRevision: status === 'fallida' || status === 'desactivada',
    reviewer: review.reviewer || null,
    model: review.model || null,
    reason: review.reason || '',
    findings,
    worktreeAlterado: Boolean(review.worktreeAlterado),
  };
}

/**
 * Review inbox card without the full diff (FR-RV-05).
 * @param {import('../tasks/store.mjs').TaskRecord | null | undefined} task
 * @returns {InboxItem | null}
 */
export function inboxItemFromTask(task) {
  if (!task?.card) return null;
  const mergeRepair = task.state === STATES.REPAIRING && task.mergeFailure;
  if (!INBOX_STATES.has(task.state) && !mergeRepair) return null;
  const card = /** @type {DeliveryCard} */ (task.card);
  return {
    id: task.id,
    title: task.title,
    state: task.state,
    version: task.version,
    risk: card.risk,
    gates: card.gates,
    declared: card.declared,
    agentSaid: {
      notes: escapeAgentText(card.agentSays ?? card.agentNotes),
      from: card.agentSaysFrom || 'agente',
      openQuestions: (card.openQuestions || []).map(escapeAgentText),
    },
    evidence: card.evidence || [],
    verifySource: card.verifySource,
    files: card.files || [],
    outOfScope: card.outOfScope || [],
    diffStats: {
      added: card.diff?.added ?? 0,
      removed: card.diff?.removed ?? 0,
    },
    verifyRef: card.verify?.ref,
    review: reviewSummary(card.review),
    enteredAt: enteredAt(task),
    sessionId: task.sessionId || null,
  };
}

/**
 * @param {string} repoRoot
 * @returns {InboxItem[]}
 */
function waveInboxItems(repoRoot) {
  /** @type {InboxItem[]} */
  const items = [];
  for (const plan of listPlans(repoRoot)) {
    for (const ws of plan.wavesState || []) {
      if (!ws?.waveCard) continue;
      items.push({
        id: `wave:${plan.id}:${ws.index}`,
        title: ws.waveCard.title,
        state: 'integracion_oleada',
        version: 1,
        risk: ws.waveCard.risk || 'alto',
        gates: ws.waveCard.gates,
        declared: [],
        agentSaid: { notes: '', from: 'silka', openQuestions: [] },
        evidence: ws.waveCard.evidence || [],
        verifySource: plan.integration?.verifySource,
        files: [],
        outOfScope: [],
        diffStats: { added: 0, removed: 0 },
        verifyRef: null,
        enteredAt: ws.waveCard.at || plan.createdAt || '',
        sessionId: null,
        planId: plan.id,
        wave: ws.index,
      });
    }
  }
  return items;
}

/**
 * @param {string} repoRoot
 * @returns {InboxItem[]}
 */
export function listInbox(repoRoot) {
  const store = readTaskStore(repoRoot);
  /** @type {InboxItem[]} */
  const taskItems = /** @type {InboxItem[]} */ (store.tasks
    .map(inboxItemFromTask)
    .filter(Boolean));
  const items = taskItems
    .concat(waveInboxItems(repoRoot))
    .sort((a, b) => {
      const ra = RISK_ORDER[a.risk || ''] ?? 9;
      const rb = RISK_ORDER[b.risk || ''] ?? 9;
      if (ra !== rb) return ra - rb;
      const ta = Date.parse(a.enteredAt || '') || 0;
      const tb = Date.parse(b.enteredAt || '') || 0;
      return ta - tb;
    });
  return items;
}
