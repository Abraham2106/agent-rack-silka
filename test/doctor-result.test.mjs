import test from 'node:test';
import assert from 'node:assert/strict';
import { STATUS, point, summarize, toJson, toText } from '../src/silka/doctor/result.mjs';

test('DR-F1 the format of a point is stable: same fields, same order', () => {
  const p = point({ id: 'node', name: 'Node', status: STATUS.OK });
  assert.deepEqual(Object.keys(p), ['id', 'name', 'status', 'cause', 'fix']);
  assert.deepEqual(p, { id: 'node', name: 'Node', status: 'ok', cause: '', fix: '' });
});

test('DR-F2 an unknown state or an unid point are rejected', () => {
  assert.throws(() => point({ id: 'x', name: 'X', status: 'quizá' }), /invalid status/);
  assert.throws(() => point({ id: '', name: 'X', status: STATUS.OK }), /ID and name/);
});

test('DR-F3 the output code is only different from zero with a failure; the notices do not count', () => {
  const ok = point({ id: 'a', name: 'A', status: STATUS.OK });
  const warn = point({ id: 'b', name: 'B', status: STATUS.WARN, cause: 'c', fix: 'f' });
  const fail = point({ id: 'c', name: 'C', status: STATUS.FAIL, cause: 'c', fix: 'f' });
  assert.equal(summarize([ok, warn]).exitCode, 0);
  assert.equal(summarize([ok, warn, fail]).exitCode, 1);
  assert.equal(summarize([ok, warn, fail]).failed, 1);
});

test('DR-F4 the JSON is valid and carries the points with status, cause and arrangement', () => {
  const fail = point({ id: 'hubs', name: 'Hubs', status: STATUS.FAIL, cause: 'dos hubs', fix: 'deja uno' });
  const parsed = JSON.parse(toJson([fail]));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.failed, 1);
  assert.deepEqual(parsed.points, [{ id: 'hubs', name: 'Hubs', status: 'falla', cause: 'dos hubs', fix: 'deja uno' }]);
});

test('DR-F5 text shows cause and arrangement only when something is not right', () => {
  const text = toText([
    point({ id: 'node', name: 'Node', status: STATUS.OK }),
    point({ id: 'hubs', name: 'Hubs', status: STATUS.FAIL, cause: 'dos hubs', fix: 'deja uno' }),
  ]);
  assert.match(text, /OK +Node/);
  assert.match(text, /cause: dos hubs/);
  assert.match(text, /fix: deja uno/);
  assert.match(text, /1 failure/);
});
