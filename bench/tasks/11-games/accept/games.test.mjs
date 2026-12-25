import test from 'node:test';
import assert from 'node:assert/strict';
import { newGame, drop, best } from '../src/connect4.mjs'; import { move, state } from '../src/twenty48.mjs'; import { fromMines, reveal, view, status } from '../src/minesweeper.mjs'; import { solve } from '../src/sudoku.mjs'; import { score, possible } from '../src/wordle.mjs';
test('connect4', () => { let g = newGame(); for (const c of [0, 1, 0, 1, 0, 1]) g = drop(g, c); assert.equal(best(g), 0); g = drop(g, 0); assert.deepEqual([g.winner, g.over, g.line[0]], ['R', true, [2, 0]]); });
test('2048', () => { assert.deepEqual(move([[2, 2], [2, 0]], 'left'), { board: [[4, 0], [2, 0]], gained: 4, moved: true }); assert.equal(state([[2, 4], [4, 2]]), 'lost'); });
test('minesweeper', () => { const g = reveal(fromMines(3, 2, [[2, 0]]), 0, 0); assert.deepEqual(view(g), ['.1#', '.1#']); assert.equal(status(reveal(g, 2, 0)), 'lost'); });
test('sudoku', () => { const p = '53..7....6..195....98....6.8...6...34..8.3..17...2...6.6....28....419..5....8..79'; assert.equal(solve(p).solution.slice(0, 9), '534678912'); assert.equal(solve(p).unique, true); });
test('wordle', () => { assert.equal(score('speed', 'erase'), 'y-yy-'); assert.deepEqual(possible(['crane', 'slate'], [{ guess: 'trace', score: score('trace', 'crane') }]), ['crane']); });
