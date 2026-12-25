// A draft has to say exactly what a plain copy would have become, and leave the state alone.
import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOps, createDraft, draftOps, released } from '../src/silka/runs/draft.mjs';

const freeze = v => { if (v && typeof v === 'object') Object.values(Object.freeze(v)).forEach(freeze); return v; };
const json = v => JSON.parse(JSON.stringify(v));

/** Runs the same change on a copy and on a draft of a frozen state. */
function same(state, change) {
  const copy = json(state);
  const frozen = freeze(json(state));
  const draft = createDraft(frozen);
  const [a, b] = [change(copy), change(draft)];
  assert.deepEqual(draft, copy);
  assert.deepEqual(json(draft), json(copy));
  const ops = json(draftOps(draft));
  const next = applyOps(frozen, ops);
  assert.deepEqual(next, json(copy));
  assert.deepEqual(frozen, state);
  assert.deepEqual(applyOps(json(state), ops, null), json(copy));
  if (b !== undefined) assert.deepEqual(json(released(b)), json(a));
  return { ops, next, frozen };
}

test('usual changes write only what they touch and share the rest', () => {
  const state = { runs: { a: { events: ['1', '2'], meta: { n: 1 } } }, events: { 1: { v: { t: 'x' } }, 2: { v: { t: 'y' } } } };
  const { ops, next, frozen } = same(state, db => { db.events['3'] = { v: { t: 'z' } }; db.runs.a.events.push('3'); });
  assert.deepEqual(ops, [{ op: 'set', path: ['events', '3'], value: { v: { t: 'z' } } }, { op: 'set', path: ['runs', 'a', 'events', 2], value: '3' }]);
  assert.equal(next.events['1'], frozen.events['1']);
  assert.equal(same(state, db => { db.runs.a.meta.n = 1; for (const e of Object.values(db.events)) void e.v.t; }).ops.length, 0);
});

test('odd changes behave like on a plain object', () => {
  const state = { a: { list: [{ i: 0 }, { i: 1 }, { i: 2 }], o: { x: { y: 1 } } }, b: {} };
  for (const change of [
    db => { db.a.list.shift(); },
    db => { const [first] = db.a.list.splice(0, 1); first.i = 9; db.a.list.push(first); },
    db => { db.a.list.reverse(); db.a.list[0].i = 7; },
    db => { db.a.list.length = 1; },
    db => { db.b.moved = db.a.o; delete db.a.o; db.b.moved.x.y = 2; },
    db => { const fresh = { n: [] }; db.b.fresh = fresh; fresh.n.push(db.a.o.x); fresh.n[0].y = 5; },
    db => { db.a.o.x = { ...db.a.o.x, z: undefined }; db.a.o.w = undefined; db.b.d = new Date(0); },
    db => { delete db.a.o.x; db.a.o.x = { y: 1 }; },
    db => { db.a.list = db.a.list.filter(r => r.i !== 1).map(r => ({ ...r, seen: true })); },
    db => { db.a = null; },
    db => { db.a.list.sort((p, q) => q.i - p.i); return db.a.list.find(r => r.i === 1); },
    db => { const kid = db.a.o.x; db.a.o = { x: kid }; kid.y = 3; return { kid, all: Object.keys(db.a), has: 'o' in db.a }; },
  ]) same(state, change);
});

test('random changes behave like on a plain object', () => {
  let seed = 7;
  const pick = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const make = depth => depth === 0 || pick(4) === 0 ? pick(5) : pick(2) ? Array.from({ length: pick(4) }, () => make(depth - 1))
    : Object.fromEntries(Array.from({ length: pick(4) }, (_, i) => ['k' + i, make(depth - 1)]));
  for (let round = 0; round < 1500; round++) {
    const state = { a: make(4), b: make(4), c: make(4) };
    const plan = Array.from({ length: 6 }, () => [pick(1000), pick(1000), pick(1000), pick(6), make(2)]);
    same(state, db => {
      for (const [r1, r2, r3, what, value] of plan) {
        const boxes = [];
        const walk = v => { if (v && typeof v === 'object') { boxes.push(v); Object.values(v).forEach(walk); } };
        walk(db);
        const box = boxes[r1 % boxes.length], keys = Object.keys(box), key = keys[r2 % keys.length];
        const other = json(boxes[r3 % boxes.length]);
        if (what === 0 && key !== undefined) box[key] = json(value);
        else if (what === 1) Array.isArray(box) ? box.push(json(value)) : (box['n' + r2 % 3] = json(value));
        else if (what === 2 && key !== undefined) Array.isArray(box) ? box.splice(Number(key), 1) : delete box[key];
        else if (what === 3) Array.isArray(box) ? box.unshift(other) : (box.moved = other);
        else if (what === 4 && Array.isArray(box)) box.reverse();
        else if (what === 5 && key !== undefined && box !== db) box[key] = box[key] && typeof box[key] === 'object' ? box[key] : 1;
      }
    });
  }
});

test('what a transaction returns has nothing of the state', () => {
  const state = freeze({ a: { list: [1, { x: 1 }] } });
  const draft = createDraft(state);
  const out = released({ inner: draft.a, map: new Map([['k', draft.a.list]]), keep: 1 });
  out.inner.list[1].x = 2;
  out.map.get('k').push(3);
  assert.deepEqual(state, { a: { list: [1, { x: 1 }] } });
  assert.deepEqual(globalThis.structuredClone(out.inner), { list: [1, { x: 2 }] });
});
