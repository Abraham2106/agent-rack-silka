import { STATES } from '../tasks/states.mjs';
import { readTaskStore } from '../tasks/store.mjs';
import { listPlans } from '../integration/store.mjs';
import { escapeAgentText } from './escape.mjs';

const RISK_ORDER = { alto: 0, medio: 1, bajo: 2 };

const INBOX_STATES = new Set([STATES.READY_FOR_REVIEW, STATES.VERIFICATION_FAILED]);

function enteredAt(task) {
  const transitions = task.transitions || [];
  for (let i = transitions.length - 1; i >= 0; i -= 1) {
    const t = transitions[i];
    if (t.to === STATES.READY_FOR_REVIEW || t.to === STATES.VERIFICATION_FAILED || t.to === STATES.REPAIRING) {
      return t.at || task.createdAt;
    }
  }
  return task.createdAt || '';
}

/**
 * review-guardrails: automatic review for the inbox. No review (disabled or never
 * launched) is null; a failure is marked "without automatic review" and does not carry findings.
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

/** Review inbox card without the full diff (FR-RV-05). */
export function inboxItemFromTask(task) {
  if (!task?.card) return null;
  const mergeRepair = task.state === STATES.REPAIRING && task.mergeFailure;
  if (!INBOX_STATES.has(task.state) && !mergeRepair) return null;
  const card = task.card;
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

function waveInboxItems(repoRoot) {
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

export function listInbox(repoRoot) {
  const store = readTaskStore(repoRoot);
  const items = store.tasks
    .map(inboxItemFromTask)
    .filter(Boolean)
    .concat(waveInboxItems(repoRoot))
    .sort((a, b) => {
      const ra = RISK_ORDER[a.risk] ?? 9;
      const rb = RISK_ORDER[b.risk] ?? 9;
      if (ra !== rb) return ra - rb;
      const ta = Date.parse(a.enteredAt) || 0;
      const tb = Date.parse(b.enteredAt) || 0;
      return ta - tb;
    });
  return items;
}