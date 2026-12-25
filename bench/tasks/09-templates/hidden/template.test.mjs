import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, TemplateError } from '../src/template.mjs';
const is = (s, data, out, o) => assert.equal(compile(s, o)(data), out, s);
test('values', () => {
  is(`{{ "a\\"b" }}{{ 'x' }}{{{ '<' }}}{{ -1.5 }}{{ null }}{{ true }}`, {}, 'a&quot;bx<-1.5true'); is('{{ l }}|{{ o }}|{{{ o }}}', { l: [1, 2], o: { a: 1 } }, '[1,2]|{&quot;a&quot;:1}|{"a":1}');
  is('{{ a.b.c }}{{ a.0 }}{{ l.length }}{{ constructor }}{{ l.map }}{{ s.length }}{{ __proto__.x }}', { l: [1], s: 'abc' }, '13'); is("{{ v }}", { v: "'&" }, '&#39;&amp;');
});
test('filters', () => {
  is('{{ a | default "x" }}{{ b | default "x" }}{{ c | default "x" }}', { a: '', b: 0 }, 'x0x'); is('{{ l | join ", " | upper }}{{ l | length }}', { l: ['a', 'b'] }, 'A, B2'); is('{{ s | cut 2 }}{{ s | cut 3 }}{{ s | cut 1 "." }}', { s: 'abc' }, 'ab…abca.');
  is('{{ d | date }} {{ n | date }}', { d: new Date('2026-02-03T10:00:00Z'), n: 0 }, '2026-02-03 1970-01-01'); is('{{ a | add 2 b }}', { a: 1, b: 3 }, '6', { filters: { add: (x, y, z) => x + y + z } }); is('{{ "a" | upper }}', {}, 'mine', { filters: { upper: () => 'mine' } }); is('{{ "a|b" }}', {}, 'a|b');
});
test('if', () => {
  const s = '{{#if a}}A{{else if b}}B{{else}}C{{/if}}'; is(s, { a: [] }, 'C'); is(s, { a: {} }, 'A'); is(s, { b: 'x' }, 'B'); is('{{#if not a and b or c}}y{{else}}n{{/if}}', { a: 1, b: 1, c: 0 }, 'n'); is('{{#if not (a or b)}}y{{/if}}', {}, 'y');
  is('{{#if (l | length) > 1}}y{{/if}}{{#if n == "1"}}z{{/if}}{{#if n <= 1 and "a" != "b"}}w{{/if}}', { l: [1, 2], n: 1 }, 'yw');
});
test('each, set and scope', () => {
  is('{{#each o as v, k}}{{k}}{{v}}{{#if not loop.last}},{{/if}}{{/each}}{{v}}', { o: { a: 1, b: 2 }, v: '!' }, 'a1,b2!'); is('{{#each a as x}}{{#each x as y}}{{loop.parent.index}}{{loop.index}}{{loop.length}} {{/each}}{{/each}}', { a: [[1, 2], [3]] }, '002 012 101 ');
  is('{{#each n as x}}a{{else}}e{{/each}}{{#each m as x}}a{{else}}e{{/each}}', { m: {} }, 'ee'); assert.throws(() => compile('{{#each n as x}}{{/each}}')({ n: 5 }), TemplateError);
  is('{{#set a = 1}}{{#if true}}{{#set a = 2}}{{a}}{{/if}}{{a}}', {}, '21'); const d = {}; compile('{{#set q = 1}}')(d); assert.deepEqual(d, {});
});
test('partials and raw', () => {
  const partials = { row: '<{{t}}{{n | default "-"}}>', tree: '{{v}}{{#each c as x}}({{> tree v=x.v c=x.c}}){{/each}}', loop: '{{> loop}}', bad: '\n{{#if}}' };
  is('{{> row}}{{> row n=1 t="q"}}{{t}}', { t: 't' }, '<t-><q1>t', { partials }); is('{{> tree}}', { v: 1, c: [{ v: 2, c: [{ v: 3 }] }] }, '1(2(3))', { partials }); assert.throws(() => compile('{{> loop}}', { partials })({}), TemplateError);
  assert.throws(() => compile('{{> bad}}', { partials })({}), e => e.template === 'bad' && e.line === 2); is('{{{{raw}}}}{{ a }}{{#if}}{{{{/raw}}}}', {}, '{{ a }}{{#if}}'); is('a{{! x }}b', {}, 'ab');
});
test('white space', () => {
  is('a \n {{~ "x" ~}} \n b', {}, 'axb'); is('a\n  {{#if true}}  \n  b\n  {{/if}}\nc', {}, 'a\n  b\nc'); is('a\r\n{{! c }}\r\nb', {}, 'a\r\nb'); is('{{#if true}} x {{/if}}\n', {}, ' x \n'); is(' {{ "v" }} \n', {}, ' v \n'); is('{{#if true~}}\n x \n{{~/if}}.', {}, 'x.');
  is('<\n\t{{> p}}\n>', {}, '<\n\ta\n\n\tb>', { partials: { p: 'a\n\nb' } });
});
test('errors', () => {
  const at = (s, l, c, o) => assert.throws(() => compile(s, o)({}), e => { assert.ok(e instanceof TemplateError, s + e); assert.deepEqual([e.line, e.column], [l, c], s); assert.ok(e.message.startsWith(`${e.template}:${l}:${c}: `)); return true; });
  at('{{ a', 1, 1); at('a{{/if}}', 1, 2); at('{{#if a}}\n{{/each}}', 2, 1); at('{{ a | nope }}', 1, 1); at('{{> nope}}', 1, 1); at('{{#each a}}{{/each}}', 1, 1); at('{{ a b }}', 1, 1); at('{{}}', 1, 1); at('x\n{{#if a}}{{else}}{{else}}{{/if}}', 2, 18); at('{{ "a }}', 1, 1); at('{{ a | f }}', 1, 1, { filters: { f() { throw Error('z'); } } }); at('{{{{raw}}}}', 1, 1);
  assert.throws(() => compile('{{ a | f }}', { filters: { f() { throw Error('z'); } } })({}), e => e.cause.message === 'z');
});
