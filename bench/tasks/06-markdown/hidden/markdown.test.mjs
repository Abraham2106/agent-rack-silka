import test from 'node:test';
import assert from 'node:assert/strict';
import { render } from '../src/markdown.mjs';
const is = (a, b) => assert.equal(render(a), b, a);
test('blocks', () => {
  is('', ''); is('```js\na < b\n\n````\nx', '<pre><code class="language-js">a &lt; b\n\n</code></pre>\n<p>x</p>\n'); is('```\n# a', '<pre><code># a\n</code></pre>\n');
  is('## A ##\n# a\n# a-2\n# ¡!\n# Año 1', '<h2 id="a">A</h2>\n<h1 id="a-2">a</h1>\n<h1 id="a-2-2">a-2</h1>\n<h1 id="section">¡!</h1>\n<h1 id="año-1">Año 1</h1>\n');
  is('#a\n####### b', '<p>#a\n####### b</p>\n'); is('* * *\n--\n___', '<hr>\n<p>--</p>\n<hr>\n'); is('> # q\n>> r\nz', '<blockquote>\n<h1 id="q">q</h1>\n<blockquote>\n<p>r</p>\n</blockquote>\n</blockquote>\n<p>z</p>\n');
  is('a  \nb\\\nc \nd  ', '<p>a<br>\nb<br>\nc\nd</p>\n'); is('a\r\n\r\nb', '<p>a</p>\n<p>b</p>\n');
});
test('lists', () => {
  is('- a\n\n- b', '<ul>\n<li><p>a</p>\n</li>\n<li><p>b</p>\n</li>\n</ul>\n'); is('3. a\n4. b\n1) c', '<ol start="3">\n<li>a</li>\n<li>b</li>\n</ol>\n<ol>\n<li>c</li>\n</ol>\n');
  is('- a\n* b', '<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>\n'); is('x\n2. a', '<p>x\n2. a</p>\n'); is('x\n- a', '<p>x</p>\n<ul>\n<li>a</li>\n</ul>\n');
  is('- a\n\n  b\n\nc', '<ul>\n<li><p>a</p>\n<p>b</p>\n</li>\n</ul>\n<p>c</p>\n'); is('1. ```\n   x\n   ```', '<ol>\n<li><pre><code>x\n</code></pre>\n</li>\n</ol>\n');
});
test('tables', () => {
  is('| a \\| b |\n|:-:|\n', '<table>\n<thead>\n<tr><th style="text-align:center">a | b</th></tr>\n</thead>\n</table>\n'); is('a|b\n-|-\n1\n', '<table>\n<thead>\n<tr><th>a</th><th>b</th></tr>\n</thead>\n</table>\n<p>1</p>\n');
  is('a|b\n-|-\n1|\n1|2|3', '<table>\n<thead>\n<tr><th>a</th><th>b</th></tr>\n</thead>\n<tbody>\n<tr><td>1</td><td></td></tr>\n<tr><td>1</td><td>2</td></tr>\n</tbody>\n</table>\n'); is('a|b\n-\n', '<p>a|b\n-</p>\n');
});
test('inline', () => {
  is('`` a`b `` `x', '<p><code>a`b</code> `x</p>\n'); is('\\*a\\* \\q', '<p>*a* \\q</p>\n'); is('***b*** a*b*c a_b_c _d_ ~~e~~', '<p><em><strong>b</strong></em> a<em>b</em>c a_b_c <em>d</em> <del>e</del></p>\n');
  is('2 * 3 * 4 **x', '<p>2 * 3 * 4 **x</p>\n'); is('*a **b** c*', '<p><em>a <strong>b</strong> c</em></p>\n'); is('<b>"&amp;', '<p>&lt;b&gt;&quot;&amp;amp;</p>\n'); is('*`*`*', '<p><em><code>*</code></em></p>\n');
});
test('links', () => {
  is('[a](b(c)d)', '<p><a href="b(c)d">a</a></p>\n'); is('![*a* "q"](x.png)', '<p><img src="x.png" alt="a &quot;q&quot;"></p>\n'); is('<https://a.b/?x&y>', '<p><a href="https://a.b/?x&amp;y">https://a.b/?x&amp;y</a></p>\n');
  is('[a](JaVa\u0001script:x) ![i](data:x) [m](mailto:a@b) [p](//h/a:b) [q](?a:b)', '<p>a i <a href="mailto:a@b">m</a> <a href="//h/a:b">p</a> <a href="?a:b">q</a></p>\n'); is('[a [b](c) d](e)', '<p>[a <a href="c">b</a> d](e)</p>\n');
  is('[**x**](y) [z] (w) [a](b c)', '<p><a href="y"><strong>x</strong></a> [z] (w) [a](b c)</p>\n'); is('[a](b "x\\"y")', '<p><a href="b" title="x&quot;y">a</a></p>\n');
});
test('time', () => { for (const c of ['*', '[', '`', '**a ', '![', '> ', '_a', '[a](', '~~a']) { const t = performance.now(); render(c.repeat(Math.min(50000 / c.length, c === '> ' ? 500 : 50000))); assert.ok(performance.now() - t < 1500, c); } });
