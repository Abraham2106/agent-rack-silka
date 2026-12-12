import { silkaError } from '../codemode/errors.mjs';

/**
 * @typedef {{ id?: string, title: string, dependsOn?: string[] }} WaveTaskSpec
 */

/**
 * Group task ids per wave: `waves` manual or dependsOn levels.
 * @param {WaveTaskSpec[]} taskSpecs
 * @param {string[][] | null | undefined} [manualWaves]
 * @returns {string[][]}
 */
export function computeWaves(taskSpecs, manualWaves) {
  const ids = taskSpecs.map((t) => t.id || t.title);
  const byId = new Map(taskSpecs.map((t, i) => [t.id || ids[i] || t.title, t]));

  if (manualWaves?.length) {
    const used = new Set();
    /** @type {string[][]} */
    const waves = [];
    for (const row of manualWaves) {
      const waveIds = row.map(String).filter(Boolean);
      for (const id of waveIds) {
        if (!byId.has(id)) {
          throw silkaError('E_TASK_INVALID', `waves: unknown task ${id}`);
        }
        used.add(id);
      }
      waves.push(waveIds);
    }
    const missing = ids.filter((id) => !used.has(id));
    if (missing.length) {
      throw silkaError('E_TASK_INVALID', `waves: missing tasks in the plan: ${missing.join(', ')}`);
    }
    return waves;
  }

  /** @type {Map<string, number>} */
  const depth = new Map();
  const visiting = new Set();

  /**
   * @param {string} id
   * @returns {number}
   */
  function depDepth(id) {
    const existing = depth.get(id);
    if (existing !== undefined) return existing;
    if (visiting.has(id)) {
      throw silkaError('E_TASK_INVALID', `Ciclo de dependsOn en ${id}`);
    }
    visiting.add(id);
    const spec = byId.get(id);
    const deps = (spec?.dependsOn || []).map(String);
    let d = 0;
    for (const dep of deps) {
      if (!byId.has(dep)) {
        throw silkaError('E_TASK_INVALID', `unknown dependsOn: ${dep}`);
      }
      d = Math.max(d, depDepth(dep) + 1);
    }
    visiting.delete(id);
    depth.set(id, d);
    return d;
  }

  for (const id of ids) depDepth(id);
  const max = Math.max(0, ...depth.values());
  /** @type {string[][]} */
  const waves = [];
  for (let w = 0; w <= max; w += 1) {
    waves.push(ids.filter((id) => depth.get(id) === w));
  }
  return waves.filter((row) => row.length);
}
