import test from 'node:test';
import assert from 'node:assert/strict';
import { run, format, LangError } from '../src/lang.mjs';
const at = (s, line, column, vars) => assert.throws(() => run(s, vars), e => { assert.ok(e instanceof LangError, s + ' ' + e); assert.deepEqual([e.line, e.column], [line, column], s); return true; });
test('precedence', () => {
  for (const [s, v] of [['2^3^2', 512], ['2^-1', 0.5], ['7 - 2 - 1', 4], ['-7 % 3', 2], ['7 % -3', -2], ['not 1 == 2', true], ['true or false and false', true], ['if 1 < 2 then 1 else 2 + 5', 1], ['(if false then 1 else 2) + 5', 7], ['-[3][0]', -3], ['1 - -1', 2]]) assert.equal(run(s), v, s);
});
test('statements', () => {
  assert.equal(run(''), null); assert.equal(run(' # hi\n;;\n'), null);
  assert.equal(run('let a = 1; let b = a = 5; a + b'), 10);
  assert.equal(run('let a =\n 1 +\n 2\n(a)'), 3);
  assert.deepEqual(run('[1,\n2\n,3]'), [1, 2, 3]);
  assert.equal(run('let x = 1; let f = () => x = x + 1; f(); f(); x'), 3);
  assert.equal(run('let len = 3; len'), 3);
  assert.equal(run('"a#b" # c'), 'a#b');
});
test('scope of variables object', () => {
  const vars = { a: 1, l: [1] };
  assert.equal(run('a = 2; a', vars), 2); assert.equal(vars.a, 1);
  assert.equal(run('let a = 5; a', vars), 5);
  assert.equal(run('f(2)', { f: n => n + 1 }), 3);
  at('toString', 1, 1); at('constructor', 1, 1, {});
});
test('types', () => {
  assert.equal(run('[1, [2]] == [1, [2]]'), true); assert.equal(run('1 == "1"'), false); assert.equal(run('len == len'), true);
  assert.equal(run('(a => a) == (a => a)'), false); assert.deepEqual(run('[1] + [2]'), [1, 2]); assert.equal(run('"a" < "b"'), true);
  assert.equal(run('false and 1'), false); assert.equal(run('true or x'), true);
  assert.equal(run('"abc"[-1]'), 'c'); assert.equal(run('str([1, "a\\"\\n", null, len, 0.5])'), '[1, "a\\"\\n", null, <function>, 0.5]');
  assert.equal(run('str("x")'), 'x'); assert.equal(run('fold([1,2,3], 0, (a, b) => a + b)'), 6); assert.deepEqual(run('filter(range(5), n => n % 2 == 1)'), [1, 3]);
  assert.equal(run('let mk = n => () => n; let a = mk(1); let b = mk(2); a() + b()'), 3);
});
test('error places', () => {
  at('1 / 0', 1, 3); at('5 % 0', 1, 3); at('1 + "a"', 1, 3); at('true and 1', 1, 6); at('let a = 1; let a = 2', 1, 16); at('b = 2', 1, 1);
  at('len(1, 2)', 1, 4); at('5(1)', 1, 2); at('[1][1]', 1, 4); at('[1][0.5]', 1, 4); at('1 < 2 < 3', 1, 7); at('(1', 1, 3); at('1 2', 1, 3);
  at('"a\\x"', 1, 1); at('1.', 1, 2); at('let if = 1', 1, 5); at('((a, b) => 1)(1)', 1, 14); at('\n\n  @', 3, 3); at('if 1 then 2 else 3', 1, 1); at('not 1', 1, 1); at('-"a"', 1, 1);
});
test('format', () => {
  for (const [s, f] of [['a=>(b=>(a+b))', 'a => b => a + b\n'], ['(-2)^2', '(-2) ^ 2\n'], ['-(2^2)', '-2 ^ 2\n'], ['2^(3^2)', '2 ^ 3 ^ 2\n'], ['(2^3)^2', '(2 ^ 3) ^ 2\n'], ['1-(2-3)', '1 - (2 - 3)\n'], ['(1-2)-3', '1 - 2 - 3\n'], ['not(a and b)', 'not (a and b)\n'], ['(not a)and b', 'not a and b\n'], ['f( 1,[ 2 ] )[0]', 'f(1, [2])[0]\n'], ['(a=>a)(1)', '(a => a)(1)\n'], ['(if a then b else c)+1', '(if a then b else c) + 1\n'], ['()=>1.50', '() => 1.5\n'], ['"a\\tb" # x', '"a\\tb"\n'], ['', '']]) {
    assert.equal(format(s), f, s); assert.equal(format(f), f);
  }
  assert.throws(() => format('1 +'), LangError);
});
