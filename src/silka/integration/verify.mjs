import { runAcceptCriteria } from '../tasks/accept.mjs';
import { assertVerifyDeclared, runVerifyWithEvidence } from '../tasks/verify.mjs';
import { runSetupWithEvidence, setupForIntegration } from '../tasks/setup.mjs';

/**
 * @typedef {import('./store.mjs').IntegrationEvidenceItem} IntegrationEvidenceItem
 * @typedef {import('./store.mjs').IntegrationConfig} IntegrationConfig
 */

/**
 * @param {string} repoRoot
 * @param {string} cwd
 * @param {IntegrationConfig | null | undefined} integration
 * @param {{ timeoutMs?: number, taskId?: string }} [options]
 * @returns {{ ok: boolean, evidence: IntegrationEvidenceItem[] }}
 */
export function runIntegrationChecks(repoRoot, cwd, integration, { timeoutMs = 120_000, taskId = 'integration' } = {}) {
  if (!integration) return { ok: true, evidence: [] };
  /** @type {IntegrationEvidenceItem[]} */
  let evidence = [];
  let ok = true;

  const setupSpec = setupForIntegration(integration, repoRoot, cwd);
  const sr = runSetupWithEvidence(repoRoot, taskId, cwd, setupSpec, {
    timeoutMs,
    repoRootForLink: repoRoot,
  });
  evidence = evidence.concat(/** @type {IntegrationEvidenceItem[]} */ (sr.items));
  ok = ok && sr.ok;

  const verifyCmds = assertVerifyDeclared(integration.verify);
  if (ok && verifyCmds.length) {
    const vr = runVerifyWithEvidence(repoRoot, taskId, cwd, verifyCmds, { timeoutMs });
    evidence = /** @type {IntegrationEvidenceItem[]} */ (vr.items);
    ok = vr.ok;
  }
  if (ok && (integration.accept || []).length) {
    const ar = runAcceptCriteria(repoRoot, taskId, cwd, integration.accept, { timeoutMs });
    evidence = evidence.concat(/** @type {IntegrationEvidenceItem[]} */ (ar.items));
    ok = ok && ar.ok;
  }
  return { ok, evidence };
}
