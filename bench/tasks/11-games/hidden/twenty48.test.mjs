import test from 'node:test';
import assert from 'node:assert/strict';
import { move, addTile, state } from '../src/twenty48.mjs';
test('move', () => {
  const b = [[2, 2, 2, 2], [4, 0, 4, 8], [2, 2, 4, 0], [0, 0, 0, 2]]; assert.deepEqual(move(b, 'left'), { board: [[4, 4, 0, 0], [8, 8, 0, 0], [4, 4, 0, 0], [2, 0, 0, 0]], gained: 20, moved: true }); assert.deepEqual(move(b, 'right').board, [[0, 0, 4, 4], [0, 0, 8, 8], [0, 0, 4, 4], [0, 0, 0, 2]]);
  assert.deepEqual(move([[2, 0, 0], [2, 0, 0], [2, 4, 0]], 'down').board, [[0, 0, 0], [2, 0, 0], [4, 4, 0]]); assert.deepEqual(move([[2, 0, 0], [2, 0, 0], [2, 4, 0]], 'up').board, [[4, 4, 0], [2, 0, 0], [0, 0, 0]]); assert.equal(move([[2, 4], [4, 2]], 'left').moved, false); assert.equal(b[0][0], 2); assert.throws(() => move(b, 'x'));
});
test('tiles and state', () => { const q = [0.5, 0.95]; assert.deepEqual(addTile([[2, 0], [0, 0]], () => q.shift()), [[2, 0], [4, 0]]); const r = [0.99, 0]; assert.deepEqual(addTile([[2, 0], [0, 0]], () => r.shift()), [[2, 0], [0, 2]]); assert.throws(() => addTile([[2]], () => 0)); assert.equal(state([[2048, 4], [8, 2]]), 'won'); assert.equal(state([[2, 4], [8, 4]]), 'playing'); assert.equal(state([[64]], 64), 'won'); assert.equal(state([[4096, 2], [4, 8]]), 'won'); });
