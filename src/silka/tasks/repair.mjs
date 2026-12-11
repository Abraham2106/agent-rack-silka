const SNIPPET_MAX = 6000;

/**
 * One failed evidence item (verify/accept command result or criterion).
 * @typedef {{ ok?: boolean, kind?: string, type?: string, cmd?: string, exitCode?: number | string | null, logSnippet?: string, ref?: string, detail?: string, pattern?: string, path?: string }} RepairEvidence
 */

/**
 * @param {unknown} text
 * @param {string} [ref]
 * @returns {string}
 */
export function truncateForRepair(text, ref) {
  const s = String(text ?? '');
  if (s.length <= SNIPPET_MAX) return s;
  return `${s.slice(0, SNIPPET_MAX)}\n…[output truncated; full log: ${ref}]`;
}

/**
 * @param {{ evidence?: RepairEvidence[], verifyRef?: string | null }} options
 * @returns {string}
 */
export function buildRepairMessage({ evidence, verifyRef }) {
  const parts = ['Silka verification failed. Fix the issues and resubmit.', ''];
  for (const e of evidence || []) {
    if (!e.ok) {
      if (e.kind === 'verify' || e.type === 'cmd') {
        parts.push(`Command: ${e.cmd}`);
        parts.push(`Exit code: ${e.exitCode ?? '?'}`);
        if (e.logSnippet) {
          parts.push(truncateForRepair(e.logSnippet, e.ref));
        } else if (e.ref) {
          parts.push(`View output in ${e.ref}`);
        }
      } else {
        parts.push(`Criterio ${e.type || e.kind}: ${e.detail || e.pattern || e.path}`);
      }
      parts.push('');
    }
  }
  if (verifyRef) parts.push(`Log verify: ${verifyRef}`);
  return parts.join('\n').trim();
}