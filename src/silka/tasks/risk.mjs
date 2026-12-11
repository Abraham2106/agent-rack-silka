import { DEFAULT_SECRET_DENYLIST, deniedFiles } from './denylist.mjs';

const SENSITIVE = [
  /^\.github\//i,
  /^\.gitlab-ci/i,
  /^\.circleci\//i,
  /azure-pipelines/i,
  /jenkinsfile/i,
  /^package\.json$/i,
  /package-lock\.json$/i,
  /yarn\.lock$/i,
  /pnpm-lock\.yaml$/i,
  /bun\.lockb$/i,
  /^\.silka\//i,
  /\.env(\.|$)/i,
  /secrets?\./i,
  /credentials/i,
];

/**
 * @param {string} file
 * @returns {boolean}
 */
export function isSensitivePath(file) {
  const norm = String(file).replace(/\\/g, '/');
  return SENSITIVE.some((re) => re.test(norm));
}

/**
 * FR-TK-06: high if you verify failure, out of scope, sensitive, or > 400 lines;
 * mean if > 120 lines; if not, come down.
 * @param {{ verifyOk: boolean, files?: readonly string[] | null, outOfScope?: readonly string[] | null, diffLines: number, allowNoVerify?: boolean, denylist?: readonly string[], reviewFindings?: Array<{ severity?: string } | null | undefined> }} options
 * @returns {{ level: string, reasons: string[], sensitiveFiles: string[], deniedFiles: string[], requiresHuman: boolean | undefined }}
 */
export function assessRisk({ verifyOk, files, outOfScope, diffLines, allowNoVerify, denylist = DEFAULT_SECRET_DENYLIST, reviewFindings }) {
  const lines = Number(diffLines) || 0;
  const sens = (files || []).filter(isSensitivePath);
  // SEC-17: touching a file from the denial list is high risk even if it is not "sensitive."
  const denied = deniedFiles(files, denylist);
  // review-guardrails (RG-05): a `grave` finding of the automatic review raises the risk to high.
  const graveReview = (reviewFindings || []).some((f) => f?.severity === 'grave');
  const reasons = [];
  if (allowNoVerify) reasons.push('sin_verify_declarado');
  if (!verifyOk) reasons.push('verify_falló');
  if (outOfScope?.length) reasons.push('fuera_de_scope');
  if (sens.length) reasons.push('archivos_sensibles');
  if (denied.length) reasons.push('archivos_denegados');
  if (lines > 400) reasons.push('diff_grande');
  if (graveReview) reasons.push('revision_automatica');
  let level = 'bajo';
  if (allowNoVerify || !verifyOk || outOfScope?.length || sens.length || denied.length || lines > 400 || graveReview) level = 'alto';
  else if (lines > 120) level = 'medio';
  return {
    level,
    reasons,
    sensitiveFiles: [...new Set([...sens, ...denied])],
    deniedFiles: denied,
    requiresHuman: allowNoVerify || sens.length > 0 || denied.length > 0 || level === 'alto',
  };
}