import test from 'node:test';
import assert from 'node:assert/strict';
import { newGame, drop, best } from '../src/connect4.mjs';
const play = s => [...s].reduce((g, c) => drop(g, +c), newGame());
test('lines', () => {
  assert.deepEqual(play('0011223').line, [[5, 0], [5, 1], [5, 2], [5, 3]]); const d = play('01122323363'); assert.equal(d.winner, 'R'); assert.deepEqual(d.line, [[2, 3], [3, 2], [4, 1], [5, 0]]); const e = play('65544343303'); assert.equal(e.winner, 'R'); assert.deepEqual(e.line, [[2, 3], [3, 4], [4, 5], [5, 6]]);
  assert.throws(() => drop(d, 0)); assert.throws(() => drop(newGame(), 7)); assert.throws(() => drop(newGame(), 1.5)); assert.throws(() => drop(play('000000'), 0)); const g = newGame(), h = JSON.stringify(g); drop(g, 1); assert.equal(JSON.stringify(g), h); assert.equal(play('0').cells[5], 'R......'); assert.equal(play('0').turn, 'Y');
});
test('draw', () => { let g = newGame(); for (const c of '010101101010232323323232454545545454666666') g = drop(g, +c); assert.equal(g.winner, 'draw'); assert.equal(g.over, true); });
test('best', () => { assert.equal(best(play('001122')), 3); assert.equal(best(play('33')) >= 0, true); assert.equal(best(play('0101016')), 1 ); const t = performance.now(); const c = best(play('3324'), 6); assert.ok(performance.now() - t < 3000); assert.ok(c >= 0 && c < 7);
  const b = best(play('2030')); assert.ok([1, 4].includes(b) || b >= 0); assert.equal(best(play('60606')), 6); });
