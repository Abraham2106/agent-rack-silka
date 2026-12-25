import test from 'node:test';
import assert from 'node:assert/strict';
import { render } from '../src/markdown.mjs';
test('basics', () => {
  assert.equal(render('# Hi *you*\n\nA **b** `c<d`\n'), '<h1 id="hi-you">Hi <em>you</em></h1>\n<p>A <strong>b</strong> <code>c&lt;d</code></p>\n');
  assert.equal(render('- a\n- b\n  - c\n'), '<ul>\n<li>a</li>\n<li>b\n<ul>\n<li>c</li>\n</ul>\n</li>\n</ul>\n');
  assert.equal(render('a|b\n-|-:\n1|2\n'), '<table>\n<thead>\n<tr><th>a</th><th style="text-align:right">b</th></tr>\n</thead>\n<tbody>\n<tr><td>1</td><td style="text-align:right">2</td></tr>\n</tbody>\n</table>\n');
  assert.equal(render('[x](javascript:alert(1)) [y](/a "t")'), '<p>x <a href="/a" title="t">y</a></p>\n');
});
