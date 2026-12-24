// Operator-side report. Use trusted, independently scored outcomes, never model claims.
import fs from 'node:fs';
import path from 'node:path';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { isCommandRequest, shadowMetrics } from '../src/silka/runs/shadow.mjs';

const [directory, project, gradesFile] = process.argv.slice(2);
if (!directory || !project || !/^[a-f0-9-]{36}$/.test(project)) {
  throw Error('Usage: node scripts/shadow-report.mjs <persistent-runs directory> <project UUID> [grades.json]');
}
const runs = createPersistentRuns({ directory: fs.realpathSync(path.resolve(directory)), authorize: id => {
  if (id !== project) throw Error('Wrong project.');
} });
const row = runs.findEnsemble(project);
if (!row) throw Error('Ensemble unavailable.');
const views = [];
let after;
do {
  const page = runs.inbox({ runId: row.rootRunId, after, limit: 100 });
  views.push(...page.items);
  after = page.hasMore ? page.nextCursor : undefined;
} while (after);
const grades = gradesFile ? JSON.parse(fs.readFileSync(gradesFile, 'utf8')) : [];
const metrics = shadowMetrics(views, Array.isArray(grades) ? grades : grades.checks);
const decisions = views.filter(e => e.source === 'coordinator' && ['child-denied','kept-local'].includes(e.kind))
  .map(e => ({ taskId: e.replyTo, decisionId: e.eventId, kind: e.kind, ...JSON.parse(e.text) }));
const commandRequests = views.filter(isCommandRequest).map(({ eventId, text }) => ({ eventId, text }));
console.log(JSON.stringify({ project, ensemble: row.id, metrics, decisions, commandRequests }, null, 2));
