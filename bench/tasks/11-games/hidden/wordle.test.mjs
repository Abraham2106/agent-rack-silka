import test from 'node:test';
import assert from 'node:assert/strict';
import { score, possible, suggest } from '../src/wordle.mjs';
test('score', () => { for (const [g, a, s] of [['allee', 'apple', 'gy--g'], ['LEVEL', 'hello', 'yg--y'], ['aaaaa', 'abaca', 'g-g-g'], ['abcde', 'fghij', '-----'], ['eerie', 'there', 'y-y-g']]) assert.equal(score(g, a), s, g); assert.throws(() => score('ab', 'abc')); });
test('possible and suggest', () => { const w = ['aaa', 'aab', 'abb', 'bbb']; assert.deepEqual(possible(w, []), w); assert.equal(suggest(w, []), 'aaa'); assert.equal(suggest(['aaaa', 'aabb', 'bbbb', 'abab', 'baba'], []), 'aaaa'); assert.equal(suggest(w, [{ guess: 'ccc', score: 'ggg' }]), null); assert.equal(suggest(['zz', 'yy'], []), 'zz'); });
