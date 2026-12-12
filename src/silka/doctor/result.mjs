// Format of a `silka doctor` diagnostic point (reading only).
// Each check has a stable ID, name, status (ok | aviso | falla), cause, and suggested fix.
// The format is contract: `silka doctor --json` returns it as it is to the manager.

/**
 * @typedef {'ok' | 'aviso' | 'falla'} DoctorStatus
 * @typedef {{ id: string, name: string, status: DoctorStatus, cause: string, fix: string }} DoctorPoint
 * @typedef {{ id: unknown, name: unknown, status: DoctorStatus, cause?: unknown, fix?: unknown }} DoctorPointInput
 * @typedef {{ ok: boolean, failed: number, warned: number, exitCode: number }} DoctorSummary
 */

/** @type {{ readonly OK: 'ok', readonly WARN: 'aviso', readonly FAIL: 'falla' }} */
export const STATUS = Object.freeze({ OK: 'ok', WARN: 'aviso', FAIL: 'falla' });

const STATUSES = new Set(Object.values(STATUS));

/**
 * Build a point with the fields in fixed order. Launch if the state is not valid.
 * @param {DoctorPointInput} input
 * @returns {DoctorPoint}
 */
export function point({ id, name, status, cause = '', fix = '' }) {
  if (!id || !name) throw new Error('doctor: each check needs an ID and name');
  if (!STATUSES.has(status)) throw new Error(`doctor: invalid status for ${id}: ${status}`);
  return { id: String(id), name: String(name), status, cause: String(cause), fix: String(fix) };
}

/**
 * Abstract: If there is any failure, the exit code is 1. Notices do not fail.
 * @param {DoctorPoint[]} points
 * @returns {DoctorSummary}
 */
export function summarize(points) {
  const failed = points.filter((p) => p.status === STATUS.FAIL).length;
  const warned = points.filter((p) => p.status === STATUS.WARN).length;
  return { ok: failed === 0, failed, warned, exitCode: failed > 0 ? 1 : 0 };
}

/**
 * Salida JSON estable: { ok, failed, warned, points: [{ id, name, status, cause, fix }] }.
 * @param {DoctorPoint[]} points
 * @returns {string}
 */
export function toJson(points) {
  const s = summarize(points);
  return JSON.stringify({
    ok: s.ok,
    failed: s.failed,
    warned: s.warned,
    points: points.map((p) => ({ id: p.id, name: p.name, status: p.status, cause: p.cause, fix: p.fix })),
  }, null, 2);
}

/** @type {Record<DoctorStatus, string>} */
const ICON = { [STATUS.OK]: 'OK   ', [STATUS.WARN]: 'WARN ', [STATUS.FAIL]: 'FAIL ' };

/**
 * Text for the terminal: one line per point and, if not well, cause and fix below.
 * @param {DoctorPoint[]} points
 * @returns {string}
 */
export function toText(points) {
  /** @type {string[]} */
  const lines = [];
  for (const p of points) {
    lines.push(`${ICON[p.status]} ${p.name}`);
    if (p.status !== STATUS.OK) {
      if (p.cause) lines.push(`        cause: ${p.cause}`);
      if (p.fix) lines.push(`        fix: ${p.fix}`);
    }
  }
  const s = summarize(points);
  lines.push('');
  lines.push(s.ok
    ? `All checks passed${s.warned ? ` (${s.warned} warning${s.warned === 1 ? '' : 's'})` : ''}.`
    : `${s.failed} failure${s.failed === 1 ? '' : 's'}${s.warned ? ` and ${s.warned} warning${s.warned === 1 ? '' : 's'}` : ''}. See the suggested fixes above.`);
  return lines.join('\n');
}
