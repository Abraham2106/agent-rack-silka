// Ensembles that a coordinator asks for (ADR-0039): the hub gives them a part of what their parent may spend,
// starts them, and tells the parent how each one ended.
import path from 'node:path';
import { DEFAULT_ACTIVE, ensembleProject } from './ensemble-workers.mjs';
import { silkaConfigDir } from './paths.mjs';
import { openChildProject } from './project-sessions.mjs';
import { named, waitsFor } from './runs/worker-store.mjs';
import { plannedFiles } from './verifier.mjs';

/**
 * @typedef {import('./ensemble-supervisor.mjs').Authority} Authority
 * @typedef {import('./ensemble-supervisor.mjs').Rack} Rack
 * @typedef {import('./hub-authority.mjs').Grant} Grant
 * @typedef {import('./runs/ensemble-methods.mjs').Ensemble} Ensemble
 */

/**
 * All but its part comes from the parent each time, so a child never has what the operator took from the parent.
 * @param {Grant} parent @param {Ensemble} row @returns {Grant}
 */
export function childGrant(parent, row) {
  const { turns = 0, agents = 1, tests } = row.part ?? {};
  const { coordinator, ...rest } = parent;
  const { children, workers, ...own } = coordinator ?? {};
  const check = workers?.check;
  const mine = check?.tests.filter(test => !tests || tests.includes(typeof test === 'string' ? test : test.file));
  const generations = (children?.generations ?? 1) - 1;
  return { ...rest, id: row.id, project: row.projectSessionId, parentId: parent.id, asked: true, maxTurns: Math.min(turns, parent.maxTurns),
    coordinator: { ...own, ...(generations > 0 ? { children: { generations } } : {}),
      workers: { ...workers, maxActive: Math.min(agents, workers?.maxActive ?? DEFAULT_ACTIVE), ...(check ? { check: { ...check, tests: mine?.length ? mine : check.tests } } : {}) } } };
}

/** @param {Rack} _ctx @param {Authority} authority @param {Grant} grant @param {(point:string)=>void} boundary */
export async function startChildren(_ctx, authority, grant, boundary) {
  if (!grant.coordinator?.children) return;
  const { runs, guard } = authority;
  const row = authority.ensemble(grant);
  const state = runs.wakes.workers.view(row);
  const due = (state.requests ?? []).filter(r => r.ensemble && r.state === 'waiting' && !waitsFor(state, r).length);
  if (!due.length || runs.wakes.halted(row)) return;
  const project = ensembleProject(grant.project);
  if (!project) return;
  let active = Object.values(state.workers ?? {}).reduce((sum, w) => sum + (w.done ? 0 : w.agents ?? 1), 0);
  for (const r of due) {
    const { turns, agents } = /** @type {import('./runs/child-store.mjs').ChildPart} */ (r.ensemble);
    // Workers that still run hold their places.
    if (active + agents > (grant.coordinator.workers?.maxActive ?? DEFAULT_ACTIVE)) return;
    if (guard.budget(grant).remaining <= turns) { runs.wakes.workers.refused(row, r.id, 'E_BUDGET_EXHAUSTED'); continue; }
    const own = openChildProject(path.join(silkaConfigDir(), 'delegation', 'shared'), project, r.id, String(r.name));
    runs.setup({ projectSessionId: own.projectSessionId });
    boundary('child-prepared');
    const parts = (r.after ?? []).map(name => `${named(state, name).commit} (${name})`);
    const child = runs.wakes.children.start(row, r.id, own, 'Request: do what the purpose of the charter says.'
      + (parts.length ? ' These parts passed their checks and are not in your base commit. The workers that need them have to start with git merge --no-edit: ' + parts.join(', ') : ''));
    if (!child) return;
    active += agents;
    boundary('child-started');
    authority.adopt(childGrant(grant, child));
  }
}

/**
 * Tells the parent about every child that ended and stops what such a child still has running.
 * @param {Rack} _ctx @param {Authority} authority @param {Grant} grant @param {(point:string)=>void} boundary
 */
export async function reportChildren(_ctx, authority, grant, boundary) {
  const { runs, guard } = authority;
  const { children, workers } = runs.wakes;
  const row = authority.ensemble(grant);
  const state = workers.view(row);
  const plan = grant.coordinator?.workers?.check;
  for (const [id, mine] of Object.entries(state.workers ?? {})) {
    const own = mine.agents && !mine.done ? authority.grants.find(g => g.id === id) : undefined;
    if (!own) continue;
    const child = authority.ensemble(own);
    // Its work is not needed any more.
    if (state.settled || state.closed) children.close(row, id, 'its parent ended');
    const s = workers.view(child);
    const used = guard.budget(own).tree[0];
    const running = Boolean(s.active) || Object.values(s.workers ?? {}).some(w => !w.done);
    const spent = !running && guard.budget(own).remaining < 1;
    const reason = s.closed ?? (s.blocked ? 'it needs a person: ' + s.blocked : spent ? 'it has no turns or no time left' : undefined);
    // Its coordinator may still correct a commit that passed.
    if (!s.settled && !reason) continue;
    children.finished(row, id, { status: s.reached ? 'completed' : 'stopped', commit: s.reached ?? null, passed: Boolean(s.reached), facts: { turnsUsed: used?.turns, turnsGiven: own.maxTurns,
      ...(s.reached ? {} : { reason, commits: Object.values(s.workers ?? {}).flatMap(w => w.commit ? [{ commit: w.commit, checked: w.judged === w.commit ? w.outcome : 'no' }] : []).slice(-20) }) } });
    boundary('child-reported');
    authority.quiet(own);
    if (s.reached && plannedFiles(plan).every(file => plannedFiles(own.coordinator?.workers?.check).includes(file))) workers.reached(row, s.reached);
  }
}
