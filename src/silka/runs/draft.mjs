// A transaction works on a draft and never on the state itself. The draft copies only what is touched, so a
// transaction costs what it changes and not what the journal holds: with 10,000 events, a copy of the whole
// state took longer than all the rest of a pass of the hub.
// The state is JSON: a tree of plain objects and arrays, and nobody may change it in place.

/**
 * @typedef {Record<string|number, unknown>} Bag
 * @typedef {{ op:string, path:Array<string|number>, value?:unknown }} Op
 * @typedef {{ base:Bag, copy:Bag|null, kids:Map<string, object>|null, touched:Set<string>|null, dirty:boolean, parent:Node|null, key:string }} Node
 */

// Asking a draft for this gives its node. Maps from drafts to nodes cost more than everything else here.
const NODE = Symbol('node');
/** @param {object} v @returns {Node|undefined} */
const draftOf = v => /** @type {{[NODE]?:Node}} */ (v)[NODE];
/** @param {unknown} v @returns {v is object} */
const isBox = v => typeof v === 'object' && v !== null;
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isPlainObject = v => isBox(v) && !Array.isArray(v);
/** @param {unknown} v What JSON leaves out of an object and turns into null in a list. */
const isDropped = v => v === undefined || typeof v === 'function' || typeof v === 'symbol';
/** @template T @param {T} v @returns {T} */
const cloneJson = v => JSON.parse(JSON.stringify(v));

/** @param {Node} node @param {string} key */
const touch = (node, key) => { (node.touched ??= new Set()).add(key); };

/** @param {Node} node */
function mark(node) {
  for (let n = /** @type {Node|null} */ (node); n && !n.dirty; n = n.parent) {
    n.dirty = true;
    if (n.parent) touch(n.parent, n.key);
  }
}

/** @param {Node} node @returns {Bag} */
function own(node) {
  if (node.copy) return node.copy;
  node.copy = /** @type {Bag} */ (Array.isArray(node.base) ? [...node.base] : { ...node.base });
  for (const [key, kid] of node.kids ?? []) node.copy[key] = kid;
  node.kids = null;
  return node.copy;
}

/** @param {Node} node @param {string} key @returns {unknown} */
function read(node, key) {
  const value = (node.copy ?? node.base)[key];
  // Only what the state itself holds needs a draft: the rest is already of this transaction.
  if (!isBox(value) || value !== node.base[key]) return value;
  const known = node.kids?.get(key);
  if (known) return known;
  const kid = wrap(/** @type {Bag} */ (value), node, key);
  if (node.copy) node.copy[key] = kid;
  else (node.kids ??= new Map()).set(key, kid);
  return kid;
}

/** @param {Node} node @param {string} key @param {unknown} value */
function write(node, key, value) {
  if (Object.hasOwn(node.copy ?? node.base, key) && read(node, key) === value) return;
  own(node)[key] = value;
  touch(node, key);
  mark(node);
}

/** @type {ProxyHandler<Bag>} The target only says whether this is a list. */
const traps = {
  get(target, key) {
    if (key === NODE) return nodeOf(target);
    const node = nodeOf(target);
    const from = node.copy ?? node.base;
    return typeof key === 'string' && Object.hasOwn(from, key) ? read(node, key) : Reflect.get(from, key);
  },
  set(target, key, value) {
    if (typeof key !== 'string') return false;
    write(nodeOf(target), key, value);
    return true;
  },
  defineProperty(target, key, { value }) {
    if (typeof key !== 'string') return false;
    write(nodeOf(target), key, value);
    return true;
  },
  deleteProperty(target, key) {
    const node = nodeOf(target);
    if (typeof key !== 'string' || !Object.hasOwn(node.copy ?? node.base, key)) return true;
    delete own(node)[key];
    touch(node, key);
    mark(node);
    return true;
  },
  has(target, key) { const node = nodeOf(target); return Reflect.has(node.copy ?? node.base, key); },
  ownKeys(target) { const node = nodeOf(target); return Reflect.ownKeys(node.copy ?? node.base); },
  getOwnPropertyDescriptor(target, key) {
    const node = nodeOf(target);
    const found = Reflect.getOwnPropertyDescriptor(node.copy ?? node.base, key);
    return found && { value: typeof key === 'string' ? read(node, key) : found.value, writable: true, enumerable: found.enumerable === true,
      configurable: !(Array.isArray(target) && key === 'length') };
  },
};

/** The target of a list has to be a list. @param {object} target @returns {Node} */
const nodeOf = target => Array.isArray(target) ? /** @type {Node} */ (draftOf(target)) : /** @type {Node} */ (target);

/** @param {Bag} base @param {Node|null} parent @param {string} key @returns {object} */
function wrap(base, parent, key) {
  /** @type {Node} */
  const node = { base, copy: null, kids: null, touched: null, dirty: false, parent, key };
  if (!Array.isArray(base)) return new Proxy(/** @type {Bag} */ (/** @type {unknown} */ (node)), traps);
  const target = Object.assign([], { [NODE]: node });
  return new Proxy(/** @type {Bag} */ (/** @type {unknown} */ (target)), traps);
}

/** @template {object} T @param {T} state @returns {T} */
export const createDraft = state => /** @type {T} */ (wrap(/** @type {Bag} */ (/** @type {unknown} */ (state)), null, ''));

/** What changed between two JSON values. @param {unknown} a @param {unknown} b @param {Array<string|number>} at @param {Op[]} ops */
function diff(a, b, at, ops) {
  if (a === b) return;
  if (isPlainObject(a) && isPlainObject(b)) {
    for (const key of Object.keys(a)) {
      if (!Object.hasOwn(b, key)) ops.push({ op: 'delete', path: [...at, key] });
      else diff(a[key], b[key], [...at, key], ops);
    }
    for (const key of Object.keys(b)) if (!Object.hasOwn(a, key)) ops.push({ op: 'set', path: [...at, key], value: b[key] });
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const shared = Math.min(a.length, b.length);
    for (let i = 0; i < shared; i++) diff(a[i], b[i], [...at, i], ops);
    for (let i = shared; i < b.length; i++) ops.push({ op: 'set', path: [...at, i], value: b[i] });
    for (let i = a.length - 1; i >= shared; i--) ops.push({ op: 'delete', path: [...at, i] });
    return;
  }
  ops.push({ op: 'set', path: at, value: b });
}

/** @param {unknown} was @param {unknown} value @param {Array<string|number>} at @param {Op[]} ops */
function changed(was, value, at, ops) {
  if (value === was) return;
  const node = isBox(value) ? draftOf(value) : undefined;
  if (node && node.base === was) collect(node, at, ops);
  else diff(was, cloneJson(value), at, ops);
}

/** @param {Node} node @param {Array<string|number>} at @param {Op[]} ops */
function collect(node, at, ops) {
  if (!node.dirty) return;
  const { base } = node;
  if (Array.isArray(base)) {
    const now = /** @type {unknown[]} */ (/** @type {unknown} */ (node.copy));
    if (!now) {
      for (const key of node.touched ?? []) changed(base[Number(key)], node.kids?.get(key), [...at, Number(key)], ops);
      return;
    }
    const shared = Math.min(base.length, now.length);
    for (let i = 0; i < shared; i++) changed(base[i], isDropped(now[i]) ? null : now[i], [...at, i], ops);
    for (let i = shared; i < now.length; i++) ops.push({ op: 'set', path: [...at, i], value: isDropped(now[i]) ? null : cloneJson(now[i]) });
    for (let i = base.length - 1; i >= shared; i--) ops.push({ op: 'delete', path: [...at, i] });
    return;
  }
  for (const key of node.touched ?? []) {
    const value = node.copy ? node.copy[key] : node.kids?.get(key);
    const had = Object.hasOwn(base, key);
    if (isDropped(value)) { if (had) ops.push({ op: 'delete', path: [...at, key] }); }
    else if (had) changed(base[key], value, [...at, key], ops);
    else ops.push({ op: 'set', path: [...at, key], value: cloneJson(value) });
  }
}

/** Everything that a transaction changed. @param {object} draft @returns {Op[]} */
export function draftOps(draft) {
  /** @type {Op[]} */
  const ops = [];
  collect(/** @type {Node} */ (draftOf(draft)), [], ops);
  return ops;
}

/** @param {unknown} v @returns {unknown} */
function copyAll(v) {
  if (!isBox(v)) return v;
  if (Array.isArray(v)) return v.map(copyAll);
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return v;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(v)) out[key] = copyAll(value);
  return out;
}

/**
 * What leaves a transaction belongs to who asked, so nothing of the state goes with it.
 * @template T @param {T} value @param {Set<object>} [seen] @returns {T}
 */
export function released(value, seen = new Set()) {
  if (!isBox(value)) return value;
  if (draftOf(value)) return /** @type {T} */ (copyAll(value));
  if (seen.has(value)) return value;
  seen.add(value);
  /** @type {unknown} */
  let out = value;
  if (Array.isArray(value)) {
    const list = value.map(v => released(v, seen));
    if (list.some((v, i) => v !== value[i])) out = list;
  } else if (value instanceof Map) {
    out = new Map([...value].map(([k, v]) => [released(k, seen), released(v, seen)]));
  } else if (value instanceof Set) {
    out = new Set([...value].map(v => released(v, seen)));
  } else if ([Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const entries = Object.entries(value).map(([k, v]) => /** @type {const} */ ([k, released(v, seen)]));
    if (entries.some(([k, v]) => v !== /** @type {Record<string, unknown>} */ (value)[k])) out = Object.fromEntries(entries);
  }
  return /** @type {T} */ (out);
}

/** @param {unknown} box @param {Set<object>|null} mine @returns {unknown} */
function mineOf(box, mine) {
  if (!mine || !isBox(box) || mine.has(box)) return box;
  const copy = Array.isArray(box) ? [...box] : { ...box };
  mine.add(copy);
  return copy;
}

/** @param {unknown} parent @param {unknown} key @returns {parent is Bag} */
function holds(parent, key) {
  return Array.isArray(parent) ? Number.isSafeInteger(key) && Number(key) >= 0 && Number(key) < parent.length
    : isPlainObject(parent) && typeof key === 'string' && Object.hasOwn(parent, key);
}

/**
 * The next state. What did not change is shared with the previous one, which stays as it was.
 * @template T @param {T} state @param {unknown} ops @param {Set<object>|null} [mine] what may be changed in place; null when it is all
 * @returns {T}
 */
export function applyOps(state, ops, mine = new Set()) {
  if (!Array.isArray(ops)) throw new Error('invalid ops');
  const root = mineOf(state, mine);
  for (const op of ops) {
    if (!isPlainObject(op) || !Array.isArray(op.path) || op.path.length === 0 || (op.op !== 'set' && op.op !== 'delete')) throw new Error('invalid op');
    let parent = root;
    for (const key of op.path.slice(0, -1)) {
      if (!holds(parent, key)) throw new Error('invalid path');
      parent = parent[key] = mineOf(parent[key], mine);
    }
    const last = op.path.at(-1);
    if (Array.isArray(parent)) {
      if (!holds(parent, last) && !(op.op === 'set' && last === parent.length)) throw new Error('invalid index');
      if (op.op === 'set') parent[last] = op.value;
      else parent.splice(last, 1);
    } else if (isPlainObject(parent) && typeof last === 'string') {
      if (op.op === 'set') parent[last] = op.value;
      else delete parent[last];
    } else throw new Error('invalid path');
  }
  return /** @type {T} */ (root);
}
