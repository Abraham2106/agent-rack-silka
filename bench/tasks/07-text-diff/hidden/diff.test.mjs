import test from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, unified, applyPatch, invert, merge } from '../src/diff.mjs';
let seed = 7; const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };
const text = n => Array.from({ length: n }, () => 'abcd'[rnd(4)]).join('\n') + (rnd(2) && n ? '\n' : '');
const lcs = (x, y) => { const L = v => v.match(/[^\n]*\n|[^\n]+$/g) ?? []; x = L(x); y = L(y); const t = Array.from({ length: x.length + 1 }, () => Array(y.length + 1).fill(0)); for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) t[i][j] = x[i - 1] === y[j - 1] ? t[i - 1][j - 1] + 1 : Math.max(t[i - 1][j], t[i][j - 1]); return x.length + y.length - 2 * t[x.length][y.length]; };
test('random pairs', () => {
  for (let k = 0; k < 400; k++) {
    const a = text(rnd(12)), b = text(rnd(12)), d = diffLines(a, b);
    assert.equal(d.filter(x => x.type !== 'add').flatMap(x => x.lines).join(''), a); assert.equal(d.filter(x => x.type !== 'remove').flatMap(x => x.lines).join(''), b);
    assert.equal(d.filter(x => x.type !== 'same').reduce((n, x) => n + x.lines.length, 0), lcs(a, b), JSON.stringify([a, b]));
    for (let i = 1; i < d.length; i++) { assert.notEqual(d[i].type, d[i - 1].type); assert.ok(!(d[i].type === 'remove' && d[i - 1].type === 'add')); }
    for (const context of [0, 1, 3]) { const p = unified(a, b, { context }); assert.equal(applyPatch(a, p), b, p); assert.equal(applyPatch(b, invert(p)), a, p); }
  }
});
test('format', () => {
  assert.equal(unified('a\n', 'a\n'), ''); assert.equal(unified('', 'x'), '--- a\n+++ b\n@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n'); assert.equal(unified('a', 'a\n', { from: 'x', to: 'y' }), '--- x\n+++ y\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n');
  const n = Array.from({ length: 20 }, (_, i) => i + '\n'), m = [...n]; m[2] = 'x\n'; m[9] = 'y\n'; assert.equal(unified(n.join(''), m.join('')).match(/^@@/gm).length, 1); m[9] = '9\n'; m[10] = 'y\n'; assert.deepEqual(unified(n.join(''), m.join('')).match(/^@@.*/gm), ['@@ -1,6 +1,6 @@', '@@ -8,7 +8,7 @@']);
  assert.equal(unified('a\nb\n', 'b\n', { context: 0 }), '--- a\n+++ b\n@@ -1 +0,0 @@\n-a\n');
});
test('apply', () => {
  const p = unified('a\nb\nc\nd\n', 'a\nB\nc\nd\n', { context: 1 }); assert.equal(applyPatch('x\ny\na\nb\nc\nd\n', p), 'x\ny\na\nB\nc\nd\n');
  assert.throws(() => applyPatch('a\nq\nc\n', p), e => e.hunk === 1); assert.throws(() => applyPatch('Z\nb\nc\n', p), e => e.hunk === 1); assert.equal(applyPatch('Z\nb\nc\n', p, { fuzz: 1 }), 'Z\nB\nc\n'); assert.equal(applyPatch('t', ''), 't');
  for (const bad of ['@@ -1,2 +1 @@\n-a\n', '--- a\n+++ b\n@@ -1 +1 @@\n*a\n', 'hello\n']) assert.throws(() => applyPatch('a\n', bad), bad);
  const t = 'k\nv\n'.repeat(6), u = t.split('\n'); u[5] = 'V'; const q = unified(t, u.join('\n'), { context: 1 }); assert.equal(applyPatch(t, q), u.join('\n'));
});
test('merge', () => {
  assert.deepEqual(merge('a\n', 'b\n', 'b\n'), { text: 'b\n', conflicts: 0 }); assert.deepEqual(merge('a\nb\n', 'A\nb\n', 'a\nB\n').conflicts, 1); assert.deepEqual(merge('a\nb\n', 'a\nb\nc\n', 'b\n'), { text: 'b\nc\n', conflicts: 0 });
  assert.deepEqual(merge('x', 'p', 'q'), { text: '<<<<<<< mine\np\n=======\nq\n>>>>>>> theirs\n', conflicts: 1 }); assert.deepEqual(merge('x\n', 's\n1\ne\n', 's\n2\ne\n', { mine: 'M', theirs: 'T' }), { text: 's\n<<<<<<< M\n1\n=======\n2\n>>>>>>> T\ne\n', conflicts: 1 });
  assert.deepEqual(merge('a\nb\nc\n', 'a\nc\n', 'a\nX\nc\n'), { text: 'a\n<<<<<<< mine\n=======\nX\n>>>>>>> theirs\nc\n', conflicts: 1 }); assert.deepEqual(merge('', 'a\n', ''), { text: 'a\n', conflicts: 0 });
  for (let k = 0; k < 200; k++) { const a = text(rnd(8)), b = text(rnd(8)); assert.deepEqual(merge(a, b, a), { text: b, conflicts: 0 }); assert.deepEqual(merge(a, a, b), { text: b, conflicts: 0 }); assert.deepEqual(merge(a, b, b), { text: b, conflicts: 0 }); }
});
test('time', () => {
  const n = Array.from({ length: 20000 }, (_, i) => 'line ' + i + '\n'), m = [...n]; for (let i = 0; i < 100; i++) m[i * 199] = 'new ' + i + '\n'; let t = performance.now(); diffLines(n.join(''), m.join('')); assert.ok(performance.now() - t < 1500);
  t = performance.now(); diffLines(n.slice(0, 2000).join(''), n.slice(5000, 7000).join('')); assert.ok(performance.now() - t < 4000);
});
