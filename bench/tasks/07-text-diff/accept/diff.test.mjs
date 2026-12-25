import test from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, unified, applyPatch, invert, merge } from '../src/diff.mjs';
const a = 'one\ntwo\nthree\n', b = 'one\n2\nthree\nfour\n';
test('diff', () => {
  assert.deepEqual(diffLines(a, b), [{ type: 'same', lines: ['one\n'] }, { type: 'remove', lines: ['two\n'] }, { type: 'add', lines: ['2\n'] }, { type: 'same', lines: ['three\n'] }, { type: 'add', lines: ['four\n'] }]);
  const p = unified(a, b); assert.equal(p, '--- a\n+++ b\n@@ -1,3 +1,4 @@\n one\n-two\n+2\n three\n+four\n');
  assert.equal(applyPatch(a, p), b); assert.equal(applyPatch(b, invert(p)), a);
});
test('merge', () => {
  assert.deepEqual(merge('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n'), { text: 'A\nb\nC\n', conflicts: 0 });
  assert.deepEqual(merge('a\n', 'b\n', 'c\n'), { text: '<<<<<<< mine\nb\n=======\nc\n>>>>>>> theirs\n', conflicts: 1 });
});
