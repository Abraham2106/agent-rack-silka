import test from 'node:test';
import assert from 'node:assert/strict';
import { create, fromMines, reveal, flag, chord, view, status } from '../src/minesweeper.mjs';
test('flags, chord, end', () => {
  let g = fromMines(3, 3, [[0, 0]]); g = flag(g, 1, 0); assert.deepEqual(view(reveal(g, 1, 0)), view(g)); g = reveal(g, 2, 2); assert.deepEqual(view(g), ['#F.', '11.', '...'].map((v, i) => i === 0 ? '#F.' : v)); assert.equal(status(g), 'playing');
  g = flag(g, 1, 0); g = reveal(g, 1, 0); assert.equal(status(g), 'won'); assert.deepEqual(view(reveal(g, 0, 0)), view(g));
  let h = reveal(fromMines(3, 1, [[0, 0]]), 1, 0); assert.deepEqual(view(chord(h, 1, 0)), ['#1#']); h = chord(flag(h, 0, 0), 1, 0); assert.deepEqual(view(h), ['F1.']); assert.equal(status(h), 'won');
  let k = reveal(fromMines(4, 1, [[0, 0], [3, 0]]), 1, 0); k = chord(flag(k, 2, 0), 1, 0); assert.equal(status(k), 'lost'); assert.deepEqual(view(k), ['X1!*']); assert.throws(() => reveal(k, 9, 0));
});
test('create and size', () => {
  let s = 1; const random = () => (s = s * 16807 % 2147483647) / 2147483647; for (let i = 0; i < 30; i++) { const g = reveal(create({ width: 5, height: 5, mines: 16, random, safe: [2, 2] }), 2, 2); assert.equal(view(g)[2][2], '.'); assert.equal(status(g), 'won'); const q = reveal(create({ width: 3, height: 3, mines: 8, random, safe: [1, 1] }), 1, 1); assert.equal(status(q), 'won'); assert.equal(view(q)[1][1], '8'); }
  assert.throws(() => create({ width: 2, height: 2, mines: 4, random, safe: [0, 0] })); const t = performance.now(); const g = reveal(fromMines(500, 500, Array.from({ length: 10 }, (_, i) => [499, i * 2])), 0, 0); assert.ok(performance.now() - t < 3000); assert.equal(view(g)[499][0], '.');
});
