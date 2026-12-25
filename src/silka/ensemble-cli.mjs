import { redactSecrets } from './redact.mjs';
import { assertRole, callerOf } from './runs/run-roles.mjs';
import { assertWriter } from './runs/writer-lineage.mjs';

export const commands = ['post', 'search', 'open', 'claim', 'spawn', 'wait', 'submit', 'budget'];
export const help = [
  'post <key> <note|question|decision|rule> <text>', 'search [query]', 'open <charter|eventId>',
  'open <evidence|diff> <sessionId>', 'claim <key> <task> <minutes>',
  'spawn <key> <task> [--board new]', 'wait <key> <wake-condition>',
  'submit <key> <full-commit>', 'budget',
];
/** What the board says are words, never a verdict. A rule is only proposed there: the operator makes it one in the charter. @type {Record<string, string>} */
const CLAIMS = { note: 'unchecked note', question: 'question', decision: 'unchecked decision', rule: 'proposed rule' };
/** @param {{source:string, kind?:string}} view */
const named = view => (['ensemble', 'worker'].includes(view.source) && CLAIMS[view.kind ?? '']) || (view.kind ?? view.source);
const bad = () => Object.assign(new Error('Invalid ensemble command. See silka help.'), { code: 'E_INPUT' });
/** @typedef {{tree:{id:string,turns:number,own:number,children:number,maxTurns:number,expiresAt:string}[],remaining:number,mode:string,state?:string}} Budget */
/** @typedef {import('./runs/ensemble-methods.mjs').Ensemble} Ensemble */

/** @param {Ensemble} row @param {Budget} budget @param {number} count @param {number} claims */
export function prefix(row, budget, count, claims) {
  const own = budget.tree[0];
  if (!own || own.id !== row.id) throw Object.assign(new Error('Wrong authority.'), { code: 'E_POLICY' });
  const value = [
    'You are an ensemble worker. Charter: silka open charter. Context: silka search. Commands: silka help.',
    '[ens] ' + row.id + ' generation ' + row.generation + ' expires ' + own.expiresAt,
    '[turns] ' + own.turns + '/' + own.maxTurns + ' own ' + own.own + ' children ' + own.children + ' available ' + budget.remaining,
    '[board] ' + count + ' events | ' + claims + ' active claims',
  ].join('\n');
  if (Buffer.byteLength(value) > 768) throw bad();
  return value;
}

/** @param {import('./persistent-runs.mjs').PersistentCore} core */
export function createBoard(core) {
  /** @param {Ensemble} row @param {string[]} argv @param {Budget} budget @returns {Record<string,unknown>} */
  return function board(row, argv, budget) {
    const [cmd, key, arg, extra] = argv;
    return core.tx(/** @returns {{value:Record<string,unknown>,changed?:boolean}} */ db => {
      const run = core.runOf(db, row.rootRunId);
      if (run.projectId !== row.projectSessionId) throw bad();
      const now = Date.parse(core.now());
      const events = run.events.map(id => db.events[id]).filter(e => e !== undefined);
      const claims = events.filter(e => e.view.source === 'ensemble' && e.view.kind === 'claim'
        && Date.parse(e.view.to ?? '') > now);
      const marker = prefix(row, budget, events.length, claims.length);
      if (cmd === 'budget' && argv.length === 1) return { value: { ...budget, prefix: marker } };
      if (cmd === 'search' && argv.length <= 2) {
        const q = key?.toLowerCase() ?? '';
        return { value: { items: events.filter(e => [e.view.eventId,e.view.text,e.view.kind].some(v => v?.toLowerCase().includes(q)))
          .map(({ view }) => ({ id: view.eventId, title: named(view) + ' ' + (view.text ?? '').split('\n')[0]?.slice(0, 80) })) } };
      }
      if (cmd === 'open' && argv.length === 2) {
        if (key === 'charter') return { value: { ...row, prefix: marker } };
        const event = events.find(e => e.view.eventId === key);
        if (!event) throw Object.assign(new Error('Unknown board record.'), { code: 'E_NOT_FOUND' });
        return { value: { ...event, says: named(event.view) } };
      }
      assertRole(db, run, callerOf(undefined, core.actor), 'editor');
      assertWriter(run, core.localNodeId);
      if (!key || !arg || !cmd || !/^[A-Za-z0-9_.:-]{1,96}$/.test(key)) throw bad();
      return core.once(db, run.id, 'ensemble', key, argv, /** @returns {{value:Record<string,unknown>,changed:boolean}} */ () => {
        const base = { source: 'ensemble' };
        if (cmd === 'spawn' && argv.length === 3) {
          const eventId = core.append(db, run, { ...base, kind: 'worker-request', text: arg });
          return { value: { eventId, prefix: marker }, changed: true };
        }
        if (cmd === 'spawn' && argv.length === 5 && extra === '--board' && argv[4] === 'new') {
          const reason = 'Child ensembles are disabled in shadow mode.';
          const eventId = core.append(db, run, { ...base, kind: 'child-denied', text: arg + '\n' + reason });
          return { value: { eventId, allowed: false, reason, next: 'Continue on the current board.' }, changed: true };
        }
        if (cmd === 'claim' && argv.length === 4 && extra && /^[1-9][0-9]{0,3}$/.test(extra) && Number(extra) <= 1440) {
          if (claims.some(e => e.view.text === arg)) throw Object.assign(new Error('Already claimed.'), { code: 'E_CONFLICT' });
          const expiresAt = new Date(now + Number(extra) * 60000).toISOString();
          const eventId = core.append(db, run, { ...base, kind: 'claim', text: arg, to: expiresAt });
          return { value: { eventId, expiresAt, holder: core.actor }, changed: true };
        }
        if (cmd === 'post' && argv.length === 4 && extra && ['note','question','decision','rule'].includes(arg)) {
          const eventId = core.append(db, run, { ...base, kind: arg, text: extra });
          return { value: { eventId }, changed: true };
        }
        if (cmd === 'wait' && argv.length === 3) {
          const eventId = core.append(db, run, { ...base, kind: 'wake-request', text: arg });
          return { value: { eventId, endTurn: true }, changed: true };
        }
        if (cmd === 'submit' && argv.length === 3 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(arg)) {
          const requestId = core.append(db, run, { ...base, kind: 'verification-request', text: arg });
          return { value: { requestId }, changed: true };
        }
        throw bad();
      });
    });
  };
}

/**
 * @param {unknown} raw
 * @param {{row:Ensemble, budget:Budget, board:ReturnType<typeof createBoard>,
 * spawn:(key:string, task:string)=>Promise<unknown>, inspect:(kind:string,id:string)=>Promise<unknown>}} deps
 */
export async function dispatchEnsemble(raw, { row, budget, board, spawn, inspect }) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 5 || raw.some(v =>
    typeof v !== 'string' || !v.trim() || v.includes('\0') || v.length > 3000 || redactSecrets(v) !== v)) throw bad();
  if (raw.length === 1 && raw[0] === 'help') return { commands: help };
  if (raw[0] === 'open' && raw.length === 3 && ['diff','evidence'].includes(raw[1])) return inspect(raw[1], raw[2]);
  if (raw.length === 5 && raw[0] === 'spawn' && raw[1] === '--board' && raw[2] === 'new') {
    return board(row, ['spawn', raw[3], raw[4], '--board', 'new'], budget);
  }
  const result = board(row, raw, budget);
  if (raw[0] === 'spawn' && raw.length === 3) return spawn(raw[1], result.prefix + '\n' + raw[2]);
  return result;
}

/**
 * `stop` and `resume` belong to the operator, so they have their own requests and stay out of the grammar above.
 * Stopping everything has to be said: PowerShell drops an empty argument, so `silka stop "$id"` can arrive without its id.
 * @param {string[]} argv @returns {[string, Record<string, unknown>]}
 */
export function ensembleRequest(argv) {
  if (argv[0] === 'resume') {
    if (argv.length > 1) throw Error('Usage: silka resume --config <ensemble-profile>');
    return ['silka_ensemble_resume', {}];
  }
  if (argv[0] !== 'stop') return ['silka', { argv }];
  if (argv.length !== 2) throw Error('Usage: silka stop <sessionId>|--all --config <ensemble-profile>');
  return ['silka_ensemble_stop', argv[1] === '--all' ? {} : { sessionId: argv[1] }];
}

/** @param {string[]} args */
export async function ensembleCli(args) {
  const argv = [...args];
  const index = argv.indexOf('--config');
  const profile = index < 0 ? process.env.SILKA_ENSEMBLE_PROFILE : argv.splice(index, 2)[1];
  if (!profile) throw Error('Provide --config <local connector profile> or SILKA_ENSEMBLE_PROFILE.');
  const [tool, request] = ensembleRequest(argv);
  const { connectProjectClient } = await import('./project-reconnect.mjs');
  const client = await connectProjectClient(profile);
  try { console.log(JSON.stringify(await client.call(tool, request))); }
  finally { await client.close(); }
}
