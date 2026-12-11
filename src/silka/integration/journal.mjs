import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{ kind?: string, planId?: string, waveIndex?: number, runId?: string | null, at?: string, [key: string]: unknown }} IntegrationJournalRow
 */

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function journalPath(repoRoot) {
  return path.join(repoRoot, '.silka', 'tasks-v1', 'integration-journal.jsonl');
}

/**
 * @param {string} repoRoot
 * @param {IntegrationJournalRow} row
 * @returns {IntegrationJournalRow}
 */
export function appendIntegrationJournal(repoRoot, row) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`;
  const file = journalPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, line);
  return row;
}

/**
 * @param {string} repoRoot
 * @returns {IntegrationJournalRow[]}
 */
export function readIntegrationJournal(repoRoot) {
  const file = journalPath(repoRoot);
  if (!fs.existsSync(file)) return [];
  return /** @type {IntegrationJournalRow[]} */ (fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l)));
}

/**
 * @param {string} repoRoot
 * @param {string} planId
 * @param {number} waveIndex
 * @returns {{ runId: string | null, phase: string | null, entries: IntegrationJournalRow[] }}
 */
export function lastOpenIntegrationRun(repoRoot, planId, waveIndex) {
  const entries = readIntegrationJournal(repoRoot).filter(
    (e) => e.planId === planId && e.waveIndex === waveIndex,
  );
  /** @type {string | null} */
  let runId = null;
  /** @type {string | null} */
  let phase = null;
  for (const row of entries) {
    if (row.kind === 'run_start') {
      runId = /** @type {string | null} */ (row.runId);
      phase = 'running';
    }
    if (row.kind === 'run_done' && row.runId === runId) {
      runId = null;
      phase = null;
    }
    if (row.kind === 'culprit_start' && !runId) {
      runId = /** @type {string | null} */ (row.runId);
      phase = 'culprit';
    }
    if (row.kind === 'culprit_done' && row.runId === runId) {
      runId = null;
      phase = null;
    }
  }
  return { runId, phase, entries };
}
