import assert from 'node:assert/strict';
import test from 'node:test';
import { opencodeUsageFromJsonl } from '../scripts/benchmark/usage.mjs';
import { countSilkaCalls, opencodeSilkaHint, silkaCallsLimit } from '../scripts/benchmark/run.mjs';
import { NO_DATA } from '../src/silka/metrics/fields.mjs';

// `opencode run --format json` real line (minimum run with opencode/hy4-flash-free).
const STEP_FINISH_REAL = JSON.stringify({
  type: 'step_finish',
  timestamp: 1795387970412,
  sessionID: 'ses_test',
  part: {
    id: 'prt_1',
    type: 'step-finish',
    reason: 'stop',
    cost: 0,
    tokens: { input: 15360, output: 3, reasoning: 13, cache: { read: 1792, write: 0 } },
  },
});

function stepWith(tokens, cost = 0) {
  return JSON.stringify({ type: 'step_finish', part: { id: 'p', type: 'step-finish', cost, tokens } });
}

test('OpenCode: usage comes from step_finish and is summed across steps', () => {
  const stdout = [
    '{"type":"step_start","part":{}}',
    stepWith({ input: 100, output: 10, reasoning: 2, cache: { read: 50, write: 5 } }, 0.001),
    stepWith({ input: 200, output: 20, reasoning: 3, cache: { read: 60, write: 0 } }, 0.002),
  ].join('\n');
  const u = opencodeUsageFromJsonl(stdout);
  assert.equal(u.tokensIn, 100 + 5 + 50 + 200 + 0 + 60);
  assert.equal(u.tokensOut, 10 + 2 + 20 + 3);
  assert.equal(u.tokensCache, 110);
  assert.ok(Math.abs(u.costUsd - 0.003) < 1e-12);
  assert.equal(u.sources.tokensIn, 'opencode:step_finish.tokens');
});

test('OpenCode: the real line of a minimal run is read as-is', () => {
  const u = opencodeUsageFromJsonl(STEP_FINISH_REAL);
  assert.equal(u.tokensIn, 15360 + 0 + 1792);
  assert.equal(u.tokensOut, 3 + 13);
  assert.equal(u.tokensCache, 1792);
  assert.equal(u.costUsd, 0);
  assert.equal(u.sources.costUsd, 'opencode:step_finish.tokens');
});

test('OpenCode: without any step_finish with usage, data stays no-data, never estimated', () => {
  for (const stdout of ['', 'no es json', '{"type":"text","part":{"text":"ok"}}']) {
    const u = opencodeUsageFromJsonl(stdout);
    assert.equal(u.tokensIn, null);
    assert.equal(u.tokensOut, null);
    assert.equal(u.tokensCache, null);
    assert.equal(u.costUsd, null);
    assert.equal(u.sources.tokensIn, NO_DATA);
    assert.equal(u.sources.costUsd, NO_DATA);
  }
});

test('OpenCode: if a usage field is missing in one step, the total is left as "no data"', () => {
  const stdout = [stepWith({ input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }), stepWith({ input: 5, output: 1 })].join('\n');
  const u = opencodeUsageFromJsonl(stdout);
  assert.equal(u.tokensIn, null);
  assert.equal(u.tokensOut, null);
  assert.equal(u.sources.tokensIn, NO_DATA);
});

test('OpenCode: the missing cost stays "no data" even if the usage exists', () => {
  const noCost = JSON.stringify({
    type: 'step_finish',
    part: { id: 'p', tokens: { input: 7, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } },
  });
  const u = opencodeUsageFromJsonl(noCost);
  assert.equal(u.tokensIn, 7);
  assert.equal(u.costUsd, null);
  assert.equal(u.sources.costUsd, NO_DATA);
});

test('Silka in OpenCode: counts distinct silka_execute calls', () => {
  const call = (id, tool) => JSON.stringify({ type: 'tool_use', part: { id, tool, state: { status: 'completed' } } });
  const stdout = [call('a', 'agent-rack_silka_execute'), call('a', 'agent-rack_silka_execute'), call('b', 'read'), call('c', 'agent-rack_silka_execute')].join('\n');
  assert.equal(countSilkaCalls(stdout), 2);
  assert.equal(countSilkaCalls(call('x', 'read')), 0);
  assert.equal(countSilkaCalls(''), 0);
});

test('Silka in OpenCode: a run without silka_execution is reported in the report', () => {
  assert.deepEqual(silkaCallsLimit([{ silkaCalls: 1 }, { silkaCalls: 1 }]), []);
  const lim = silkaCallsLimit([{ silkaCalls: 0 }, { silkaCalls: 1 }, { silkaCalls: 0 }]);
  assert.equal(lim.length, 1);
  assert.match(lim[0], /2 of 3 tasks/);
  assert.deepEqual(silkaCallsLimit([{ silkaCalls: null }]), []);
});

test('Silka in OpenCode: the instruction sets the agent, model and workspace', () => {
  const hint = opencodeSilkaHint('C:\\tmp\\wt', 'opencode/hy4-flash-free');
  assert.match(hint, /silka_execute/);
  assert.match(hint, /agent: 'opencode'/);
  assert.match(hint, /model: 'opencode\/hy4-flash-free'/);
  assert.match(hint, /workspace: 'C:\\tmp\\wt'/);
});
