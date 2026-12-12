import { escapeAgentText } from '../review/escape.mjs';
import { partitionByScope } from './scope.mjs';
import { assessRisk } from './risk.mjs';

/**
 * FR-TK-05: card with git diff, evidence and risk; agentSays does not affect gates.
 * @param {import('./store.mjs').TaskRecord} task
 * @param {{ diff?: { files?: string[], added?: number, removed?: number, statText?: string } | null, evidence?: Array<{ ok: boolean }>, verifyRef?: string | null, agentSays?: string, verifySource?: string }} [options]
 * @returns {object}
 */
export function buildDeliveryCard(task, {
  diff,
  evidence,
  verifyRef,
  agentSays,
  verifySource,
} = {}) {
  const { inScope, outOfScope } = partitionByScope(diff?.files || [], task.scope);
  const diffLines = (Number(diff?.added) || 0) + (Number(diff?.removed) || 0);
  const list = evidence || [];
  // allOk = all items of evidence ok (setup, session, diff, verify, accept).
  // Only a few evidence items were checked and the card was "pass" with a fallen session or no changes (BUG-07/09).
  const allOk = list.every((e) => e.ok);
  const risk = assessRisk({
    verifyOk: allOk,
    files: diff?.files,
    outOfScope,
    diffLines,
    allowNoVerify: task.allowNoVerify,
  });
  const notes = escapeAgentText(agentSays || '');
  return {
    id: task.id,
    title: task.title,
    state: task.state,
    declared: task.deliver,
    agentSays: notes,
    agentSaysFrom: 'agente',
    agentNotes: notes,
    evidence: list,
    verifySource: verifySource || task.verifySource || 'declarado',
    files: inScope,
    filesAll: diff?.files || [],
    outOfScope,
    verify: {
      ok: allOk,
      ref: verifyRef,
    },
    diff: {
      added: diff?.added ?? 0,
      removed: diff?.removed ?? 0,
      summary: diff?.statText || '',
    },
    openQuestions: task.openQuestions || [],
    // model-routing (FR-MR-03): role, agent, model and rule with which you ran the session.
    routing: task.routing || null,
    risk: risk.level,
    riskDetail: risk,
    // review-guardrails: it is filled in review/auto.mjs when the automatic review is activated.
    review: null,
    gates: allOk ? 'pass' : 'fail',
    version: task.version,
    baseCommit: task.baseCommit,
    worktreePath: task.worktreePath,
  };
}