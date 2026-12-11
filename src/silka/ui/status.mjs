import { clip } from '../format.mjs';

/**
 * @typedef {{ branch: string, head: string }} StatusRepo
 */
/**
 * @typedef {{ at: string, file: string }} StatusConflict
 */
/**
 * @typedef {{ startedAt?: string, files?: string[], ambiguous?: string[], status?: string, agent: string, from?: string, summary?: string }} StatusTask
 */
/**
 * @typedef {{ author: string, text: string }} StatusDecision
 */
/**
 * @typedef {{ repo: StatusRepo | null, graph?: string, conflicts?: StatusConflict[], tasks?: StatusTask[], decisions?: StatusDecision[] }} StatusBoard
 */

/**
 * @param {StatusBoard | null} board
 * @returns {string[]}
 */
export function statusLines(board) {
  /** @type {string[]} */
  const lines = [];
  if (!board) {
    lines.push('No workspace selected.');
    return lines;
  }
  lines.push(board.repo
    ? `${board.repo.branch}  @  ${board.repo.head ? board.repo.head.slice(0, 7) : 'no commits'}`
    : 'not a Git repository');
  if (board.graph) lines.push(board.graph);
  const conflicts = (board.conflicts || []).filter((conflict) => Date.now() - Date.parse(conflict.at) < 6 * 60 * 60 * 1000);
  lines.push(conflicts.length ? 'Conflicts' : 'No conflicts');
  for (const conflict of conflicts.slice(0, 4)) lines.push(`! ${conflict.file}`);
  lines.push('Tasks');
  const tasks = [...(board.tasks || [])].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, 8);
  if (!tasks.length) lines.push('No tasks registered');
  for (const task of tasks) {
    const files = [...(task.files || []), ...(task.ambiguous || []).map((file) => `${file}?`)]
      .filter((file) => !file.startsWith('.silka/') && !file.startsWith('.git/') && !file.startsWith('graphify-out/'))
      .slice(0, 4)
      .join(', ');
    lines.push(`${task.status === 'running' ? '▶' : '●'} ${task.agent} ${task.from || ''} ${files || 'no files'}`);
    if (task.summary) lines.push(`  ${task.summary}`);
  }
  lines.push('Decisions');
  if (!board.decisions?.length) lines.push('No decisions');
  for (const decision of (board.decisions || []).slice(0, 3)) lines.push(`${decision.author}: ${decision.text}`);
  return lines;
}

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Box
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {{ height: number, columns: number, board: StatusBoard | null }} opts
 * @returns {unknown}
 */
export function renderStatus(h, Box, Text, { height, columns, board }) {
  const lines = statusLines(board).slice(0, Math.max(1, height - 3));
  return h(
    Box,
    { flexGrow: 1, height, borderStyle: 'single', borderColor: 'gray', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
    h(Text, { bold: true }, 'Status'),
    ...lines.map((line, index) => h(
      Text,
      { key: `status-${index}`, color: line.startsWith('!') ? 'red' : undefined, dimColor: line.startsWith('  '), wrap: 'truncate' },
      clip(line, columns - 4),
    )),
  );
}
