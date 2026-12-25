import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, TemplateError } from '../src/template.mjs';
test('template', () => {
  assert.equal(compile('Hi {{ user.name | upper }}!')({ user: { name: '<b>' } }), 'Hi &lt;B&gt;!');
  assert.equal(compile('{{#each l as x, i}}\n{{i}}={{x}}\n{{else}}\nnone\n{{/each}}\n')({ l: ['a', 'b'] }), '0=a\n1=b\n');
  assert.equal(compile('a\n  {{> p}}\n', { partials: { p: 'x\ny\n' } })({}), 'a\n  x\n  y\n');
  assert.throws(() => compile('a\n {{#if x}}'), e => e instanceof TemplateError && e.line === 2 && e.column === 2);
});
