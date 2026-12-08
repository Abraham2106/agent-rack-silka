// model-routing (openspec/changes/model-routing): .silka/routing.json table, resolution and registration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Isolated Config: the record of models not available lives here, never in ~ / .config/silka.
process.env.SILKA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-routing-config-'));

const { gitRun } = await import('../src/silka/tasks/git.mjs');
const { createTaskManager } = await import('../src/silka/tasks/manager.mjs');
const { buildDeliveryCard } = await import('../src/silka/tasks/card.mjs');
const { formatRoutingTable, loadRouting, resolveRouting } = await import('../src/silka/routing.mjs');
const { STATES } = await import('../src/silka/tasks/states.mjs');

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-routing-'));
  gitRun(dir, ['init', '-b', 'main']);
  gitRun(dir, ['config', 'user.email', 't@example.com']);
  gitRun(dir, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  gitRun(dir, ['add', 'README.md']);
  gitRun(dir, ['commit', '-m', 'base']);
  return dir;
}

function writeRouting(repo, body) {
  fs.mkdirSync(path.join(repo, '.silka'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.silka', 'routing.json'), typeof body === 'string' ? body : JSON.stringify(body));
}

function markUnavailable(agent, model) {
  const file = path.join(process.env.SILKA_CONFIG_DIR, 'models-unavailable.json');
  const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  cur[agent] = { ...(cur[agent] || {}), [model]: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(cur));
}

function clearUnavailable() {
  fs.rmSync(path.join(process.env.SILKA_CONFIG_DIR, 'models-unavailable.json'), { force: true });
}

/** Start the pending tasks with a fake hub that records each payload of agent_session_create. */
async function startWithFakeHub(repo, specs, opts = {}) {
  const mgr = createTaskManager(repo, { preferManual: false, maxConcurrentTasks: 10 });
  await mgr.launch(specs.map((s) => ({ scope: 'x', deliver: 'x', verify: 'node -e "0"', setup: 'node -e "0"', title: s.id, ...s })), { manual: false });
  const payloads = [];
  const logs = [];
  const callHub = async (name, args) => {
    if (name !== 'agent_session_create') return { content: [{ type: 'text', text: '{}' }] };
    payloads.push(args);
    return { content: [{ type: 'text', text: JSON.stringify({ sessionId: `s-${payloads.length}` }) }] };
  };
  await mgr.startPendingSessions({ callHub, log: (m) => logs.push(m), ...opts });
  return { mgr, payloads, logs };
}

const CHICA = { role: 'implementar', size: 'chica' };

test('MR-01: without routing.json the table is empty and startup uses the default (current behavior)', async () => {
  const repo = initTempRepo();
  assert.deepEqual(loadRouting(repo).rules, {});
  const { mgr, payloads } = await startWithFakeHub(repo, [{ id: 'mr-01', ...CHICA }], { defaultAgent: 'codex', defaultModel: 'gpt-def' });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].agent, 'codex');
  assert.equal(payloads[0].model, 'gpt-def');
  const row = mgr.list().find((t) => t.id === 'mr-01');
  assert.equal(row.routing.rule, 'defecto');
  assert.equal(row.routing.agentRule, 'defecto');
});

test('MR-02: an unknown role fails the load by naming the role, and the task is not launched', async () => {
  const repo = initTempRepo();
  writeRouting(repo, { rules: { ejecutar: { chica: { models: ['x'] } } } });
  assert.throws(() => loadRouting(repo), (err) => /ejecutar/.test(err.message));
  const { mgr, payloads, logs } = await startWithFakeHub(repo, [{ id: 'mr-02', ...CHICA }]);
  assert.equal(payloads.length, 0, 'no session is created with an invalid table');
  assert.match(logs.join('\n'), /ejecutar/);
  assert.match(mgr.list().find((t) => t.id === 'mr-02').startError || '', /ejecutar/);
});

test('MR-02: JSON malformed and unknown size also fail', () => {
  const repo = initTempRepo();
  writeRouting(repo, '{ no es json');
  assert.throws(() => loadRouting(repo), (err) => /Invalid JSON/.test(err.message));
  writeRouting(repo, { rules: { implementar: { enorme: { models: ['x'] } } } });
  assert.throws(() => loadRouting(repo), (err) => /enorme/.test(err.message));
});

test('MR-03: the explicit model of the task wins on the table', async () => {
  const repo = initTempRepo();
  writeRouting(repo, { rules: { implementar: { chica: { agent: 'cursor', models: ['tabla-y'] } } } });
  const { mgr, payloads } = await startWithFakeHub(repo, [{ id: 'mr-03', ...CHICA, model: 'explicito-x' }]);
  assert.equal(payloads[0].model, 'explicito-x');
  assert.equal(payloads[0].agent, 'cursor', 'the agent with no explicit model follows the table');
  const row = mgr.list().find((t) => t.id === 'mr-03');
  assert.equal(row.routing.rule, 'explícito');
});

test('MR-04: a small task to implement without a model uses the one the table assigns', async () => {
  const repo = initTempRepo();
  writeRouting(repo, { rules: { implementar: { chica: { agent: 'codex', models: ['gpt-chica'] }, grande: { models: ['gpt-grande'] } } } });
  const { payloads } = await startWithFakeHub(repo, [{ id: 'mr-04', ...CHICA }], { defaultModel: 'gpt-def' });
  assert.equal(payloads[0].model, 'gpt-chica');
  assert.equal(payloads[0].agent, 'codex');
});

test('MR-05: the card shows the used role, agent, model and rule', async () => {
  const repo = initTempRepo();
  writeRouting(repo, { rules: { implementar: { chica: { agent: 'codex', models: ['gpt-chica'] } } } });
  const { mgr } = await startWithFakeHub(repo, [{ id: 'mr-05', ...CHICA }]);
  const row = mgr.list().find((t) => t.id === 'mr-05');
  assert.equal(row.state, STATES.WORKING);
  const card = buildDeliveryCard(row, { diff: { files: [], added: 0, removed: 0 }, evidence: [] });
  assert.deepEqual(
    { role: card.routing.role, agent: card.routing.agent, model: card.routing.model, rule: card.routing.rule },
    { role: 'implementar', agent: 'codex', model: 'gpt-chica', rule: 'tabla' },
  );
});

test('MR-06: if the first model of the rule is not available, it falls to the next and notes it', async () => {
  const repo = initTempRepo();
  writeRouting(repo, { rules: { implementar: { chica: { agent: 'codex', models: ['gpt-caro', 'gpt-barato'] } } } });
  markUnavailable('codex', 'gpt-caro');
  try {
    const { mgr, payloads } = await startWithFakeHub(repo, [{ id: 'mr-06', ...CHICA }]);
    assert.equal(payloads[0].model, 'gpt-barato');
    const row = mgr.list().find((t) => t.id === 'mr-06');
    assert.equal(row.routing.fallback.from, 'gpt-caro');
    assert.equal(row.routing.fallback.to, 'gpt-barato');
  } finally {
    clearUnavailable();
  }
});

test('MR-06: If no model of the rule serves, use the default and note it on the card', () => {
  const routing = parseTable({ rules: { implementar: { chica: { agent: 'codex', models: ['a', 'b'] } } } });
  markUnavailable('codex', 'a');
  markUnavailable('codex', 'b');
  try {
    const r = resolveRouting({ ...CHICA }, { routing, defaultAgent: 'codex', defaultModel: 'defecto-m' });
    assert.equal(r.model, 'defecto-m');
    assert.equal(r.rule, 'defecto');
    assert.match(r.fallback.reason, /no model .* is available/);
  } finally {
    clearUnavailable();
  }
});

test('silka routing show: the effective table lists the nine pairs and marks entries using defaults', () => {
  const repo = initTempRepo();
  let text = formatRoutingTable(repo, { defaultAgent: 'codex', defaultModel: 'gpt-def' });
  assert.match(text, /no \.silka\/routing\.json/);
  assert.equal(text.split('\n').filter((l) => /^ {2}\w+\/\w+: /.test(l)).length, 9);
  assert.match(text, /implementar\/chica: default/);
  writeRouting(repo, { rules: { revisar: { grande: { agent: 'cursor', models: ['m1', 'm2'] } } } });
  text = formatRoutingTable(repo, { defaultAgent: 'codex' });
  assert.match(text, /revisar\/grande: agent=cursor models=m1 > m2/);
});

test('silka routing show prints the effective table from the CLI', async () => {
  const { spawnSync } = await import('node:child_process');
  const repo = initTempRepo();
  writeRouting(repo, { rules: { planificar: { grande: { agent: 'codex', models: ['m-plan'] } } } });
  const cli = fileURLToPath(new URL('../src/silka/cli.mjs', import.meta.url));
  const config = path.join(repo, 'agent-rack.test.json');
  fs.writeFileSync(config, JSON.stringify({
    allowedWorkspaces: [repo],
    agents: { codex: { name: 'Codex fixture', command: 'node' } },
  }));
  const out = spawnSync(process.execPath, [cli, 'routing', 'show', '--workspace', repo], {
    encoding: 'utf8',
    env: { ...process.env, SILKA_CONFIG: config },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /planificar\/grande: agent=codex models=m-plan/);
  assert.match(out.stdout, /implementar\/chica: default/);
});

function parseTable(raw) {
  const repo = initTempRepo();
  writeRouting(repo, raw);
  return loadRouting(repo);
}
