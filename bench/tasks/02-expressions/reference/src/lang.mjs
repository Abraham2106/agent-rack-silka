export class LangError extends Error { constructor(message, at) { super(`${at.line}:${at.column}: ${message}`); this.name = 'LangError'; this.line = at.line; this.column = at.column; } }
const WORDS = new Set(['let', 'true', 'false', 'null', 'if', 'then', 'else', 'and', 'or', 'not']);
const COMPARE = new Set(['==', '!=', '<', '<=', '>', '>=']), LEFT = { '+': 8, '-': 8, '*': 9, '/': 9, '%': 9 };
const CONTINUES = new Set(['+', '-', '*', '/', '%', '^', ',', '=>', '=', 'and', 'or', ...COMPARE]);
function lex(source) {
  const out = [], open = []; let i = 0, line = 1, start = 0;
  const fail = (m, at) => { throw new LangError(m, at); };
  while (i < source.length) {
    const c = source[i], at = { line, column: i - start + 1 };
    if (c === '\n') { const last = out.at(-1); if (!open.length && last && !CONTINUES.has(last.op)) out.push({ op: ';', newline: true, ...at }); i++; line++; start = i; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#') { while (i < source.length && source[i] !== '\n') i++; continue; }
    if (c === '"') {
      let v = ''; for (i++; source[i] !== '"'; i++) { if (i >= source.length || source[i] === '\n') fail('The text does not close', at); if (source[i] !== '\\') { v += source[i]; continue; } const e = { n: '\n', t: '\t', '"': '"', '\\': '\\' }[source[++i]]; if (e === undefined) fail('Unknown escape', at); v += e; }
      i++; out.push({ value: v, ...at }); continue;
    }
    let m = /^\d+(?:\.\d+)?/.exec(source.slice(i, i + 400)); if (m) { i += m[0].length; out.push({ value: Number(m[0]), ...at }); continue; }
    m = /^[A-Za-z_]\w*/.exec(source.slice(i, i + 400)); if (m) { i += m[0].length; out.push(WORDS.has(m[0]) ? { op: m[0], ...at } : { name: m[0], ...at }); continue; }
    m = /^(?:=>|==|!=|<=|>=|[-+*\/%^<>=()[\],;])/.exec(source.slice(i, i + 2)); if (!m) fail('Unexpected ' + c, at);
    if ('(['.includes(m[0])) open.push(m[0]); if (')]'.includes(m[0])) open.pop(); i += m[0].length; out.push({ op: m[0], ...at });
  }
  out.push({ op: 'end', line, column: i - start + 1 }); return out;
}
function parse(source) {
  const t = lex(source); let p = 0; const peek = () => t[p], is = op => t[p].op === op, take = () => t[p++], bad = (k = peek()) => { throw new LangError('Not expected here: ' + (k.op ?? k.name ?? JSON.stringify(k.value)), k); }, need = op => is(op) ? take() : bad();
  const list = close => { const out = []; while (!is(close)) { out.push(expr()); if (is(',')) { take(); if (is(close)) bad(); } else break; } need(close); return out; };
  const lambdaAt = () => { if (t[p].name && t[p + 1].op === '=>') return true; if (!is('(')) return false; let k = p + 1; if (t[k].op === ')') return t[k + 1].op === '=>'; for (; ;) { if (!t[k].name) return false; k++; if (t[k].op === ')') return t[k + 1].op === '=>'; if (t[k].op !== ',') return false; k++; } };
  function expr() {
    if (peek().name && t[p + 1].op === '=') { const n = take(); take(); return { k: 'set', name: n.name, at: n, value: expr() }; }
    if (lambdaAt()) { const names = []; if (is('(')) { take(); while (!is(')')) { const n = take(); if (names.includes(n.name)) bad(n); names.push(n.name); if (is(',')) take(); } take(); } else names.push(take().name); take(); return { k: 'fn', names, body: expr() }; }
    if (is('if')) { const at = take(), test = expr(); need('then'); const yes = expr(); need('else'); return { k: 'if', at, test, yes, no: expr() }; }
    return or();
  }
  const or = () => { let a = and(); while (is('or')) { const at = take(); a = { k: 'or', at, a, b: and() }; } return a; };
  const and = () => { let a = not(); while (is('and')) { const at = take(); a = { k: 'and', at, a, b: not() }; } return a; };
  const not = () => { if (is('not')) { const at = take(); return { k: 'not', at, a: not() }; } const a = sum(8); if (!COMPARE.has(peek().op)) return a; const at = take(), b = sum(8); if (COMPARE.has(peek().op)) bad(); return { k: 'bin', at, a, b }; };
  const sum = level => { let a = level === 9 ? unary() : sum(9); while (LEFT[peek().op] === level) { const at = take(); a = { k: 'bin', at, a, b: level === 9 ? unary() : sum(9) }; } return a; };
  const unary = () => { if (is('-')) { const at = take(); return { k: 'neg', at, a: unary() }; } const a = call(); if (is('^')) { const at = take(); return { k: 'bin', at, a, b: unary() }; } return a; };
  function call() {
    let a = atom();
    for (; ;) if (is('(')) { const at = take(); a = { k: 'call', at, a, args: list(')') }; } else if (is('[')) { const at = take(), i = expr(); need(']'); a = { k: 'at', at, a, i }; } else return a;
  }
  function atom() {
    const c = take(); if ('value' in c) return { k: 'value', v: c.value }; if (c.name) return { k: 'name', name: c.name, at: c };
    if (c.op === 'true' || c.op === 'false') return { k: 'value', v: c.op === 'true' }; if (c.op === 'null') return { k: 'value', v: null };
    if (c.op === '(') { const e = expr(); need(')'); return e; } if (c.op === '[') return { k: 'list', items: list(']') }; return bad(c);
  }
  const out = [];
  for (; ;) { while (is(';')) take(); if (is('end')) return out; if (is('let')) { take(); const n = peek().name ? take() : bad(); need('='); out.push({ k: 'let', name: n.name, at: n, value: expr() }); } else out.push(expr()); if (!is(';') && !is('end')) bad(); }
}
class Fn { constructor(names, body, scope) { this.names = names; this.body = body; this.scope = scope; } }
const quote = s => '"' + s.replace(/["\\\n\t]/g, c => ({ '"': '\\"', '\\': '\\\\', '\n': '\\n', '\t': '\\t' })[c]) + '"', isFn = v => v instanceof Fn || typeof v === 'function';
const show = (v, inside) => typeof v === 'string' ? inside ? quote(v) : v : Array.isArray(v) ? '[' + v.map(x => show(x, true)).join(', ') + ']' : isFn(v) ? '<function>' : String(v);
const same = (a, b) => Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => same(x, b[i])) : a === b;
const BUILT = { len: 1, map: 2, filter: 2, fold: 3, range: 1, str: 1 };
// A machine with its own stack: depth does not depend on that of JavaScript.
function* go(e, s) {
  const no = (m, at = e.at) => { throw new LangError(m, at); }, bool = v => typeof v === 'boolean' ? v : no('This needs true or false');
  switch (e.k) {
    case 'value': return e.v;
    case 'name': { for (let q = s; q; q = q.up) if (q.v.has(e.name)) return q.v.get(e.name); return no('Unknown name ' + e.name); }
    case 'let': { if (s.v.has(e.name)) no(e.name + ' exists already'); const v = yield [e.value, s]; if (s.v.has(e.name)) no(e.name + ' exists already'); s.v.set(e.name, v); return v; }
    case 'set': { const v = yield [e.value, s]; for (let q = s; q; q = q.up) if (q.v.has(e.name)) { if (q.fixed) no(e.name + ' cannot change'); q.v.set(e.name, v); return v; } return no('Unknown name ' + e.name); }
    case 'fn': return new Fn(e.names, e.body, s);
    case 'if': return yield [bool(yield [e.test, s]) ? e.yes : e.no, s];
    case 'or': return bool(yield [e.a, s]) || bool(yield [e.b, s]);
    case 'and': return bool(yield [e.a, s]) && bool(yield [e.b, s]);
    case 'not': return !bool(yield [e.a, s]);
    case 'neg': { const v = yield [e.a, s]; return typeof v === 'number' ? -v : no('This needs a number'); }
    case 'list': { const out = []; for (const x of e.items) out.push(yield [x, s]); return out; }
    case 'bin': {
      const a = yield [e.a, s], b = yield [e.b, s], op = e.at.op, both = t => typeof a === t && typeof b === t;
      if (op === '==') return same(a, b); if (op === '!=') return !same(a, b);
      if (COMPARE.has(op)) { if (!both('number') && !both('string')) no('This needs two numbers or two texts'); return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b; }
      if (op === '+' && both('string')) return a + b; if (op === '+' && Array.isArray(a) && Array.isArray(b)) return [...a, ...b]; if (!both('number')) no('Wrong types for ' + op);
      if ('/%'.includes(op) && b === 0) no('Division by zero'); return op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : op === '^' ? a ** b : a - b * Math.floor(a / b);
    }
    case 'at': { const v = yield [e.a, s], i = yield [e.i, s]; if (typeof v !== 'string' && !Array.isArray(v)) no('This has no parts'); if (!Number.isInteger(i) || i >= v.length || i < -v.length) no('Out of range'); return v[i < 0 ? i + v.length : i]; }
    case 'call': { const f = yield [e.a, s], args = []; for (const x of e.args) args.push(yield [x, s]); return yield apply(f, args, e.at); }
  }
}
const apply = (f, args, at) => [{ call: true, f, args, at }];
function* invoke({ f, args, at }) {
  const no = m => { throw new LangError(m, at); };
  if (f instanceof Fn) { if (args.length !== f.names.length) no('Wrong number of arguments'); return yield [f.body, { v: new Map(f.names.map((n, i) => [n, args[i]])), up: f.scope }]; }
  if (typeof f !== 'function') no('This is not a function');
  if (!f.built) { try { return f(...args.map(a => outside(a))) ?? null; } catch (e) { return no(String(e?.message ?? e)); } }
  if (args.length !== BUILT[f.built]) no('Wrong number of arguments'); const [a, b, c] = args, list = v => Array.isArray(v) ? v : no('This needs a list');
  if (f.built === 'len') return typeof a === 'string' || Array.isArray(a) ? a.length : no('This has no length'); if (f.built === 'str') return show(a);
  if (f.built === 'range') return Number.isInteger(a) && a >= 0 ? Array.from({ length: a }, (_, i) => i) : no('Wrong range');
  if (f.built === 'map') { const out = []; for (const x of list(a)) out.push(yield apply(b, [x], at)); return out; }
  if (f.built === 'filter') { const out = []; for (const x of list(a)) { const v = yield apply(b, [x], at); if (typeof v !== 'boolean') no('This needs true or false'); if (v) out.push(x); } return out; }
  let v = b; for (const x of list(a)) v = yield apply(c, [v, x], at); return v;
}
function machine(first) {
  const stack = [first]; let v, error, thrown = false;
  while (stack.length) {
    let r; try { r = thrown ? stack.at(-1).throw(error) : stack.at(-1).next(v); thrown = false; } catch (e) { stack.pop(); error = e; thrown = true; continue; }
    if (r.done) { stack.pop(); v = r.value; } else { stack.push(r.value[0].call ? invoke(r.value[0]) : go(r.value[0], r.value[1])); v = undefined; }
  }
  if (thrown) throw error; return v;
}
const outside = v => v instanceof Fn ? (...args) => outside(machine(invoke({ f: v, args, at: { line: 1, column: 1 } }))) : Array.isArray(v) ? v.map(outside) : v;
export function run(source, variables = {}) {
  const program = parse(source), built = { v: new Map(Object.keys(BUILT).map(n => { const f = () => { }; f.built = n; return [n, f]; })), fixed: true };
  const top = { v: new Map(Object.entries(variables)), up: built }, scope = { v: new Map(), up: top }; let v = null;
  for (const e of program) v = machine(go(e, scope)); return outside(v);
}
const level = e => ({ set: 1, fn: 2, if: 3, or: 4, and: 5, not: 6, neg: 10 })[e.k] ?? (e.k === 'bin' ? COMPARE.has(e.at.op) ? 7 : LEFT[e.at.op] ?? 11 : 12);
function text(e, min = 0) {
  const own = level(e), w = () => {
    switch (e.k) {
      case 'value': return typeof e.v === 'string' ? quote(e.v) : String(e.v); case 'name': return e.name; case 'list': return '[' + e.items.map(x => text(x)).join(', ') + ']';
      case 'let': return `let ${e.name} = ${text(e.value)}`; case 'set': return `${e.name} = ${text(e.value)}`; case 'fn': return (e.names.length === 1 ? e.names[0] : `(${e.names.join(', ')})`) + ' => ' + text(e.body);
      case 'if': return `if ${text(e.test)} then ${text(e.yes)} else ${text(e.no)}`; case 'or': return text(e.a, 4) + ' or ' + text(e.b, 5); case 'and': return text(e.a, 5) + ' and ' + text(e.b, 6); case 'not': return 'not ' + text(e.a, 6);
      case 'neg': return '-' + text(e.a, 10); case 'call': return text(e.a, 12) + '(' + e.args.map(x => text(x)).join(', ') + ')'; case 'at': return text(e.a, 12) + '[' + text(e.i) + ']';
      default: { const op = e.at.op; return op === '^' ? text(e.a, 12) + ' ^ ' + text(e.b, 10) : own === 7 ? `${text(e.a, 8)} ${op} ${text(e.b, 8)}` : `${text(e.a, own)} ${op} ${text(e.b, own + 1)}`; }
    }
  };
  return own < min ? '(' + w() + ')' : w();
}
export const format = source => parse(source).map(e => text(e) + '\n').join('');
