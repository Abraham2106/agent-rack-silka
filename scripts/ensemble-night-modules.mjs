// The work e2e-ensemble-night.mjs asks for, in the order it is posted. `needs`
// names a module that has to pass before this one is requested. Every test holds
// at least one case that a quick first answer gets wrong.

/** @type {{ name: string, exports: string, needs?: string, ask: string, test: string }[]} */
export const modules = [
  { name: 'ranges', exports: 'mergeRanges',
    ask: 'mergeRanges(list) takes half-open integer ranges [start, end] in any order and returns new sorted ranges that cover the same numbers. Ranges that overlap or touch become one. A range whose end is not after its start is empty and is dropped. The input and its inner arrays are never modified or returned.',
    test: String.raw`
  const input = [[8, 10], [1, 3], [3, 5], [9, 12], [20, 20], [6, 4]];
  const copy = structuredClone(input);
  assert.deepEqual(mergeRanges(input), [[1, 5], [8, 12]]);
  assert.deepEqual(input, copy);
  assert.deepEqual(mergeRanges([]), []);
  assert.deepEqual(mergeRanges([[0, 10], [2, 3], [10, 11]]), [[0, 11]]);
  assert.deepEqual(mergeRanges([[5, 6], [-3, -1], [-20, -10], [-2, 0]]), [[-20, -10], [-3, 0], [5, 6]]);
  const one = [[1, 2]];
  mergeRanges(one)[0][1] = 99;
  assert.deepEqual(one, [[1, 2]]);` },
  { name: 'csv', exports: 'parseCsv',
    ask: 'parseCsv(text) returns the rows of an RFC 4180 text as arrays of strings. Lines end in LF or CRLF. A quoted field may hold commas, line breaks, which are kept as they are, and quotes written twice. One line break at the end of the text adds no row, an empty line elsewhere is a row with one empty field, and an empty text has no rows. A quoted field that never closes throws a SyntaxError.',
    test: String.raw`
  assert.deepEqual(parseCsv(''), []);
  assert.deepEqual(parseCsv('a,,c'), [['a', '', 'c']]);
  assert.deepEqual(parseCsv('a,\n'), [['a', '']]);
  assert.deepEqual(parseCsv('a\n\nb\n'), [['a'], [''], ['b']]);
  assert.deepEqual(parseCsv('\n'), [['']]);
  assert.deepEqual(parseCsv('""\n'), [['']]);
  assert.deepEqual(parseCsv('x\r\n"1\r\n2, ""two""",y\r\n'), [['x'], ['1\r\n2, "two"', 'y']]);
  assert.deepEqual(parseCsv('" a ", b '), [[' a ', ' b ']]);
  assert.throws(() => parseCsv('a,"b\nc'), SyntaxError);` },
  { name: 'schedule', exports: 'freeSlots', needs: 'ranges',
    ask: 'freeSlots(busy, from, to, length) returns, in order, the half-open gaps [start, end] of at least length inside [from, to] that no busy range covers. busy has the form that mergeRanges accepts and may reach outside the window. Use mergeRanges from ./ranges.mjs.',
    test: String.raw`
  const busy = [[13, 14], [9, 10], [10, 11]];
  assert.deepEqual(freeSlots(busy, 8, 17, 1), [[8, 9], [11, 13], [14, 17]]);
  assert.deepEqual(freeSlots(busy, 8, 17, 2), [[11, 13], [14, 17]]);
  assert.deepEqual(freeSlots([[16, 30], [0, 9]], 8, 17, 1), [[9, 16]]);
  assert.deepEqual(freeSlots([[0, 5], [20, 30]], 8, 17, 9), [[8, 17]]);
  assert.deepEqual(freeSlots([[0, 5], [20, 30]], 8, 17, 10), []);
  assert.deepEqual(freeSlots([[7, 12], [12, 18]], 8, 17, 1), []);
  assert.deepEqual(freeSlots([], 3, 3, 1), []);` },
  { name: 'semver', exports: 'compareVersions',
    ask: 'compareVersions(a, b) returns -1, 0 or 1 by the precedence of Semantic Versioning 2.0.0, including prereleases. Build metadata does not count. Numbers can have any number of digits. A text that is not a valid version throws a TypeError.',
    test: String.raw`
  const sorted = ['1.0.0-0', '1.0.0-2', '1.0.0-11', '1.0.0-0a', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11',
    '1.0.0-rc.1', '1.0.0', '1.0.99999999999999999998', '1.0.99999999999999999999', '1.0.100000000000000000000', '1.2.0', '1.10.0', '2.0.0'];
  sorted.forEach((a, i) => sorted.forEach((b, j) => assert.equal(compareVersions(a, b), Math.sign(i - j), a + ' and ' + b)));
  assert.equal(compareVersions('1.0.0+one', '1.0.0+two.01'), 0);
  assert.equal(compareVersions('1.0.0-a+b-c', '1.0.0-a'), 0);
  for (const bad of ['', '1.0', 'v1.0.0', '01.0.0', '1.0.0-01', '1.0.0-', '1.0.0-a..b', '1.0.0+', ' 1.0.0', '1.0.0\n']) {
    assert.throws(() => compareVersions(bad, '1.0.0'), TypeError, JSON.stringify(bad));
    assert.throws(() => compareVersions('1.0.0', bad), TypeError, JSON.stringify(bad));
  }` },
  { name: 'wrap', exports: 'wrapText',
    ask: 'wrapText(text, width) breaks a text into lines of at most width characters, putting as many words on each line as fit with one space between them. A word longer than width starts on a new line and is cut into pieces of width characters, and the next word may continue the line of its last piece. One or more blank lines separate paragraphs, and the result keeps exactly one blank line between them. No line starts or ends with a space. Width counts characters as code points.',
    test: String.raw`
  assert.equal(wrapText('the quick  brown\nfox', 10), 'the quick\nbrown fox');
  assert.equal(wrapText('aa bbbbbbb cc', 4), 'aa\nbbbb\nbbb\ncc');
  assert.equal(wrapText('aa bbbbb c', 4), 'aa\nbbbb\nb c');
  assert.equal(wrapText('aaaa bbbb', 4), 'aaaa\nbbbb');
  assert.equal(wrapText('aaaaaaaa b', 4), 'aaaa\naaaa\nb');
  assert.equal(wrapText('  one two\n \n\n\nthree  ', 7), 'one two\n\nthree');
  assert.equal(wrapText('', 5), '');
  assert.equal(wrapText(' \n\n ', 5), '');
  assert.equal(wrapText('😀😀😀 😀', 2), '😀😀\n😀\n😀');` },
  { name: 'satisfies', exports: 'satisfies', needs: 'semver',
    ask: 'satisfies(version, range) tells whether a version is in a range. A range is one or more sets joined by ||, and a set is one or more comparators separated by spaces that must all hold. A comparator is an operator (<, <=, >, >=, = or ^, with = when it is missing) directly followed by a full version. ^ allows changes that keep the leftmost nonzero number of major, minor and patch: ^1.2.3 is below 2.0.0, ^0.2.3 below 0.3.0, ^0.0.3 below 0.0.4 and ^0.0.0 below 0.0.1. Precedence alone decides, also for prereleases. An invalid version or comparator throws a TypeError, also when another set already matched. Use compareVersions from ./semver.mjs.',
    test: String.raw`
  for (const [version, range, expected] of [['1.2.3', '^1.2.0', true], ['1.1.9', '^1.2.0', false], ['2.0.0', '^1.2.0', false], ['2.0.0-rc.1', '^1.2.0', true],
    ['0.2.5', '^0.2.3', true], ['0.3.0', '^0.2.3', false], ['0.0.3', '^0.0.3', true], ['0.0.4', '^0.0.3', false], ['0.0.0', '^0.0.0', true], ['0.0.1', '^0.0.0', false],
    ['1.4.9', '>=1.0.0 <1.5.0', true], ['1.5.0', '>=1.0.0 <1.5.0', false], ['1.5.0', '>=1.0.0 <1.5.0 || =1.5.0', true], ['3.0.0', '<1.0.0||>2.0.0  <3.0.0', false],
    ['1.0.0', '1.0.0', true], ['1.0.1', '1.0.0', false], ['1.0.0+x', '<=1.0.0', true], ['1.3.0', '^1.2.0-beta.2', true], ['1.2.0-beta.1', '^1.2.0-beta.2', false]]) {
    assert.equal(satisfies(version, range), expected, version + ' in ' + range);
  }
  for (const range of ['', '1.0', '~1.0.0', '1.0.0 ||', '1.0.0 || x', '>= 1.0.0']) assert.throws(() => satisfies('1.0.0', range), TypeError, JSON.stringify(range));
  assert.throws(() => satisfies('1', '1.0.0'), TypeError);` },
  { name: 'cache', exports: 'createCache',
    ask: 'createCache({ max, ttl, now }) returns { get, set, has, size }. now() gives the time. An entry expires once ttl or more has passed since it was last set, and reading does not extend that. get(key) returns the value or undefined and makes the entry the most recently used; has(key) changes nothing. set(key, value) also makes it the most recently used. When a new key would exceed max live entries, the least recently used live entry is dropped, and an expired entry never takes the place of a live one. size() counts live entries. undefined is a valid value.',
    test: String.raw`
  let time = 0;
  const cache = createCache({ max: 2, ttl: 10, now: () => time });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.deepEqual([cache.has('a'), cache.has('b'), cache.has('c')], [true, false, true]);
  cache.has('a');
  cache.set('d', 4);
  assert.deepEqual([cache.has('a'), cache.has('c'), cache.has('d')], [false, true, true], 'has does not refresh');
  cache.set('c', 5);
  assert.deepEqual([cache.get('d'), cache.get('c'), cache.size()], [4, 5, 2], 'a known key drops nothing');
  time = 10;
  assert.deepEqual([cache.size(), cache.has('c'), cache.get('c')], [0, false, undefined]);
  time = 20;
  cache.set('old', 1);
  time = 25;
  cache.set('young', 2);
  cache.get('old');
  time = 30;
  cache.set('new', 3);
  assert.deepEqual([cache.has('old'), cache.has('young'), cache.has('new'), cache.size()], [false, true, true, 2], 'the expired one goes first');
  cache.set('new', undefined);
  assert.deepEqual([cache.has('new'), cache.get('new')], [true, undefined]);
  cache.set('__proto__', 7);
  assert.equal(cache.get('__proto__'), 7);` },
  { name: 'topo', exports: 'orderNodes',
    ask: 'orderNodes(graph) takes an object that maps each name to the list of names it depends on, and returns every name after all its dependencies. A name that only appears as a dependency is included. At each step it takes, of the names that are ready, the one that sorts first by plain string comparison. When there is a cycle it throws an Error whose cycle property is the shortest cycle through the first name, by that comparison, that is part of any cycle: that name, then each dependency followed, and that name again.',
    test: String.raw`
  assert.deepEqual(orderNodes({ b: ['a'], a: [], c: ['a'] }), ['a', 'b', 'c']);
  assert.deepEqual(orderNodes({ a: ['z'], z: [], b: [] }), ['b', 'z', 'a']);
  assert.deepEqual(orderNodes({ app: ['lib', 'lib'], Base: [] }), ['Base', 'lib', 'app']);
  assert.deepEqual(orderNodes({ constructor: ['toString'] }), ['toString', 'constructor']);
  assert.deepEqual(orderNodes({}), []);
  const cycle = graph => { try { orderNodes(graph); } catch (error) { return error.cycle; } return 'no error'; };
  assert.deepEqual(cycle({ d: ['b'], a: ['c'], b: ['a'], c: ['b'] }), ['a', 'c', 'b', 'a']);
  assert.deepEqual(cycle({ a: ['b'], b: ['b'] }), ['b', 'b']);
  assert.deepEqual(cycle({ a: ['b', 'd'], b: ['c'], c: ['a'], d: ['a'] }), ['a', 'd', 'a']);` },
  { name: 'memoize', exports: 'memoize', needs: 'cache',
    ask: 'memoize(fn, { max, ttl, now }) returns a function that calls fn once for each distinct list of arguments, compared as JSON, and keeps the result with createCache from ./cache.mjs under the same three options. undefined is a result like any other. When fn returns a promise, calls made while it is pending share it, and a rejected one is forgotten, so that the next call tries again. Forgetting it must not remove a newer result of the same arguments. A fn that throws keeps nothing. this is passed on.',
    test: String.raw`
  let time = 0;
  let calls = 0;
  const options = { max: 2, ttl: 10, now: () => time };
  const double = memoize(async n => { calls++; await null; if (n < 0) throw Error('negative'); return n * 2; }, options);
  assert.deepEqual(await Promise.all([double(2), double(2)]), [4, 4]);
  assert.equal(calls, 1);
  await assert.rejects(double(-1), /negative/);
  await assert.rejects(double(-1), /negative/);
  assert.equal(calls, 3);
  time = 10;
  await double(2);
  assert.equal(calls, 4);
  const seen = [];
  const log = memoize((...args) => { seen.push(args); }, options);
  log(1, 2); log(1, 2); log('1', 2); log([1, 2]);
  assert.deepEqual(seen, [[1, 2], ['1', 2], [[1, 2]]]);
  const settle = [];
  const late = memoize(() => new Promise((resolve, reject) => { settle.push({ resolve, reject }); }), options);
  const first = late('x');
  time = 20;
  const second = late('x');
  settle[0].reject(Error('late'));
  await assert.rejects(first, /late/);
  settle[1].resolve('kept');
  assert.equal(await second, 'kept');
  assert.equal(await late('x'), 'kept');
  assert.equal(settle.length, 2);
  const shop = { price: 3, total: memoize(function (n) { return this.price * n; }, options) };
  assert.equal(shop.total(2), 6);
  let tries = 0;
  const flaky = memoize(() => { if (!tries++) throw Error('once'); return 'ok'; }, options);
  assert.throws(() => flaky(), /once/);
  assert.equal(flaky(), 'ok');` },
  { name: 'varint', exports: 'encode, decode',
    ask: 'encode(list) turns a list of BigInt into one Uint8Array, and decode(bytes) returns that list. Each number is mapped with zigzag (0, -1, 1, -2 become 0, 1, 2, 3) and written as an unsigned LEB128: seven bits per byte, lowest first, with the high bit set on every byte except its last. Numbers are signed 64-bit integers. encode throws a RangeError for one outside that range, and decode throws a RangeError for one outside it, one longer than ten bytes or a last one that is cut short.',
    test: String.raw`
  assert.deepEqual([...encode([0n, -1n, 1n, -2n, 150n])], [0, 1, 2, 3, 172, 2]);
  const list = [2n ** 63n - 1n, -(2n ** 63n), 0n, 64n, -64n, -65n, 2n ** 53n + 1n];
  assert.deepEqual(decode(encode(list)), list);
  assert.equal(encode([-(2n ** 63n)]).length, 10);
  assert.ok(encode([]) instanceof Uint8Array);
  assert.deepEqual(decode(new Uint8Array(0)), []);
  assert.deepEqual(decode(Uint8Array.of(9, 0, 3, 9).subarray(1, 3)), [0n, -2n]);
  for (const n of [2n ** 63n, -(2n ** 63n) - 1n]) assert.throws(() => encode([1n, n]), RangeError);
  assert.throws(() => decode(Uint8Array.of(2, 128)), RangeError);
  assert.throws(() => decode(new Uint8Array(12).fill(128, 0, 11)), RangeError);
  assert.throws(() => decode(new Uint8Array(10).fill(255, 0, 9).fill(2, 9)), RangeError);` },
  { name: 'template', exports: 'render',
    ask: 'render(text, data) replaces every {{path}} with the value at that dotted path of data, escaped for HTML (& < > " and \' become &amp; &lt; &gt; &quot; and &#39;), and every {{{path}}} with the value as it is. Spaces around the path are ignored. Only own properties count, and a missing, null or undefined value becomes an empty text. A backslash directly before {{ writes the tag without the backslash and without replacing it. An inserted value is never rendered again.',
    test: String.raw`
  assert.equal(render('Hi {{ user.name }}!', { user: { name: '<Ann & "Bo\'s">' } }), 'Hi &lt;Ann &amp; &quot;Bo&#39;s&quot;&gt;!');
  assert.equal(render('{{{x}}}|{{x}}', { x: '<b>$&</b>' }), '<b>$&</b>|&lt;b&gt;$&amp;&lt;/b&gt;');
  assert.equal(render('{{n}}{{f}}[{{z}}{{u}}{{a.b.c}}{{n.x.y}}]', { n: 0, f: false, z: null, a: {} }), '0false[]');
  assert.equal(render('[{{constructor.name}}{{list.length}}{{s.at}}]', { list: [1, 2], s: 'x' }), '[2]');
  assert.equal(render(String.raw${'`'}\{{x}} \{{{x}}} {{x}}${'`'}, { x: 1 }), '{{x}} {{{x}}} 1');
  assert.equal(render('{{a}}{{b}}', { a: '{{b}}', b: 'B' }), '{{b}}B');
  assert.equal(render('{{{a}}}', { a: '{{b}}', b: 'B' }), '{{b}}');
  assert.equal(render('no { tags } here', {}), 'no { tags } here');` },
  { name: 'frames', exports: 'pack, unpack', needs: 'varint',
    ask: 'pack(texts) joins texts into one Uint8Array. Each one is its length in UTF-8 bytes, written with encode from ./varint.mjs, followed by those bytes. unpack(bytes) returns { texts, rest }: the complete texts in order, and in rest how many bytes at the end belong to one that is not complete yet. Use encode and decode from ./varint.mjs. A length that is negative or that decode rejects for another reason than being cut short throws a RangeError.',
    test: String.raw`
  const texts = ['a', '', 'ñandú 😀', 'x'.repeat(300)];
  const bytes = pack(texts);
  assert.deepEqual([...bytes.subarray(0, 4)], [2, 97, 0, 24]);
  assert.deepEqual(unpack(bytes), { texts, rest: 0 });
  assert.deepEqual(unpack(bytes.subarray(0, bytes.length - 1)), { texts: texts.slice(0, 3), rest: 301 });
  assert.deepEqual(unpack(bytes.subarray(2)), { texts: texts.slice(1), rest: 0 });
  assert.deepEqual(unpack(bytes.subarray(0, 3 + 13 + 1)), { texts: texts.slice(0, 3), rest: 1 });
  assert.deepEqual(unpack(new Uint8Array(0)), { texts: [], rest: 0 });
  assert.throws(() => unpack(Uint8Array.of(1, 97)), RangeError);
  assert.throws(() => unpack(new Uint8Array(12).fill(128)), RangeError);` },
];

/** @param {typeof modules[number]} module */
export const testSource = ({ name, exports, needs, test }) => [
  "import test from 'node:test';", "import assert from 'node:assert/strict';",
  ...(needs ? [
    "import { registerHooks } from 'node:module';",
    `const source = new URL('./${name}.mjs', import.meta.url).href;`,
    `const dependency = new URL('./${needs}.mjs', import.meta.url).href;`,
    'let imported = false;',
    'const hook = registerHooks({ resolve(specifier, context, next) {',
    '  const result = next(specifier, context);',
    '  if (context.parentURL === source && result.url === dependency) imported = true;',
    '  return result;',
    '} });',
    `const { ${exports} } = await import(source);`,
    'hook.deregister();',
    `assert.ok(imported, '${name}.mjs must import ${needs}.mjs');`,
  ] : [`import { ${exports} } from './${name}.mjs';`]),
  '', `test('${name}', async () => {${test}\n});`, ''].join('\n');
