/**
 * Deep equality as Vitest's `toEqual` defines it: asymmetric matchers on
 * either side, custom testers first, `Object.is` for primitives, undefined
 * properties ignored.
 */

const tagOf = (v) => Object.prototype.toString.call(v);

export function isAsymmetric(v) {
  return v !== null && typeof v === 'object' && typeof v.asymmetricMatch === 'function' && v.$$typeof === ASYMMETRIC;
}

export const ASYMMETRIC = Symbol.for('vc-test.asymmetric');

export function equals(a, b, customTesters = []) {
  return eq(a, b, [], [], customTesters, hasDefinedKey);
}

function hasDefinedKey(obj, key) {
  return hasKey(obj, key) && obj[key] !== undefined;
}

function hasKey(obj, key) {
  return Object.hasOwn(obj, key);
}

function keys(obj, has) {
  const out = [];
  for (const k of Object.keys(obj)) if (has(obj, k)) out.push(k);
  for (const s of Object.getOwnPropertySymbols(obj)) {
    if (Object.getOwnPropertyDescriptor(obj, s)?.enumerable && has(obj, s)) out.push(s);
  }
  return out;
}

function asymmetric(a, b) {
  const aa = isAsymmetric(a);
  const bb = isAsymmetric(b);
  if (aa && bb) return undefined;
  if (aa) return a.asymmetricMatch(b);
  if (bb) return b.asymmetricMatch(a);
  return undefined;
}

function isDomNode(v) {
  return v !== null && typeof v === 'object' && typeof v.nodeType === 'number' && typeof v.nodeName === 'string' && typeof v.isEqualNode === 'function';
}

function eq(a, b, aStack, bStack, customTesters, has) {
  const asym = asymmetric(a, b);
  if (asym !== undefined) return asym;

  const context = { equals: (x, y, testers = customTesters) => equals(x, y, testers) };
  for (const tester of customTesters) {
    const r = tester.call(context, a, b, customTesters);
    if (r !== undefined) return r;
  }

  if (a instanceof Error && b instanceof Error) return errorsEqual(a, b, aStack, bStack, customTesters, has);

  if (Object.is(a, b)) return true;

  const className = tagOf(a);
  if (className !== tagOf(b)) return false;

  switch (className) {
    case '[object Boolean]':
    case '[object String]':
    case '[object Number]':
      if (typeof a !== typeof b) return false;
      if (typeof a !== 'object') return Object.is(a, b);
      return Object.is(a.valueOf(), b.valueOf());
    case '[object Date]': {
      const x = +a;
      const y = +b;
      return x === y || (Number.isNaN(x) && Number.isNaN(y));
    }
    case '[object RegExp]':
      return a.source === b.source && a.flags === b.flags;
  }

  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;

  if (isDomNode(a) && isDomNode(b)) return a.isEqualNode(b);

  let length = aStack.length;
  while (length--) {
    if (aStack[length] === a) return bStack[length] === b;
    if (bStack[length] === b) return false;
  }
  aStack.push(a);
  bStack.push(b);
  try {
    if (className === '[object Array]' && a.length !== b.length) return false;
    const aKeys = keys(a, has);
    if (keys(b, has).length !== aKeys.length) return false;
    for (const key of aKeys) {
      if (!has(b, key) || !eq(a[key], b[key], aStack, bStack, customTesters, has)) return false;
    }
    return true;
  } finally {
    aStack.pop();
    bStack.pop();
  }
}

function errorsEqual(a, b, aStack, bStack, customTesters, has) {
  if (a.name !== b.name || a.message !== b.message) return false;
  if (!eq(a.cause, b.cause, aStack, bStack, customTesters, has)) return false;
  if (a instanceof AggregateError && b instanceof AggregateError && !eq(a.errors, b.errors, aStack, bStack, customTesters, has)) return false;
  const skip = new Set(['stack', 'message', 'name', 'cause', 'errors']);
  const own = (e) => keys(e, has).filter((k) => !skip.has(k));
  const ak = own(a);
  if (own(b).length !== ak.length) return false;
  return ak.every((k) => has(b, k) && eq(a[k], b[k], aStack, bStack, customTesters, has));
}

function isIterable(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v[Symbol.iterator] === 'function';
}

/** Map, Set and other iterables compared by their entries. Arrays fall through to key comparison. */
export function iterableEquality(a, b, customTesters = [], aStack = [], bStack = []) {
  if (!isIterable(a) || !isIterable(b)) return undefined;
  if (a.constructor !== b.constructor) return false;
  let length = aStack.length;
  while (length--) if (aStack[length] === a) return bStack[length] === b;
  aStack.push(a);
  bStack.push(b);
  const testers = [...customTesters.filter((t) => t !== iterableEquality), (x, y) => iterableEquality(x, y, customTesters, aStack, bStack)];
  try {
    if (a.size !== undefined) {
      if (a.size !== b.size) return false;
      if (a instanceof Set) {
        for (const v of a) {
          if (!b.has(v) && ![...b].some((w) => equals(v, w, testers))) return false;
        }
        return true;
      }
      if (a instanceof Map) {
        for (const [k, v] of a) {
          if (b.has(k) && equals(v, b.get(k), testers)) continue;
          let found = false;
          for (const [k2, v2] of b) {
            if (equals(k, k2, testers) && equals(v, v2, testers)) {
              found = true;
              break;
            }
          }
          if (!found) return false;
        }
        return true;
      }
    }
    const bi = b[Symbol.iterator]();
    for (const v of a) {
      const next = bi.next();
      if (next.done || !equals(v, next.value, testers)) return false;
    }
    if (!bi.next().done) return false;
    return true;
  } finally {
    aStack.pop();
    bStack.pop();
  }
}

/** Every key of `subset` present in `object` with an equal value, recursively: `toMatchObject`. */
export function subsetEquality(object, subset, customTesters = []) {
  const seen = new WeakMap();
  const inner = (obj, sub) => {
    if (sub === null || typeof sub !== 'object' || isAsymmetric(sub)) return undefined;
    if (obj === null || typeof obj !== 'object') return false;
    if (seen.has(sub) && seen.get(sub).has(obj)) return true;
    if (!seen.has(sub)) seen.set(sub, new WeakSet());
    seen.get(sub).add(obj);
    if (Array.isArray(sub)) {
      if (!Array.isArray(obj) || obj.length !== sub.length) return false;
      return sub.every((v, i) => equals(obj[i], v, [...customTesters, iterableEquality, subsetTester]));
    }
    return keys(sub, hasKey).every((k) => {
      if (!(k in Object(obj))) return false;
      return equals(obj[k], sub[k], [...customTesters, iterableEquality, subsetTester]);
    });
  };
  const subsetTester = (o, s) => inner(o, s);
  return inner(object, subset);
}

