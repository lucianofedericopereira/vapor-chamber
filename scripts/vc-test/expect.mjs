/**
 * `expect`, with the matchers the two suites call (docs/vc-test.md, Scope).
 *
 * A custom matcher registered with `expect.extend` is called with the matcher
 * context src/vitest-pure.ts reads: `isNot`, `equals`, `customTesters`, and
 * `utils.stringify`, `utils.diff` and `utils.iterableEquality`.
 */
import { ASYMMETRIC, equals, isAsymmetric, iterableEquality, subsetEquality } from './equals.mjs';
import { diff, stringify } from './format.mjs';

export class AssertionError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'AssertionError';
    Object.assign(this, extra);
  }
}

const show = (v) => stringify(v, 10, { min: true });

/** Shared state of the running test: assertion count and the custom testers. */
export const expectState = { assertionCalls: 0, customTesters: [] };

const utils = {
  stringify,
  diff,
  iterableEquality,
  subsetEquality,
  printReceived: show,
  printExpected: show,
  matcherHint: (name) => `expect(received).${name}(expected)`,
};

function contextFor(isNot, promise) {
  return {
    isNot,
    promise,
    equals: (a, b, testers = []) => equals(a, b, testers),
    customTesters: expectState.customTesters,
    utils,
    assertionCalls: expectState.assertionCalls,
  };
}

function mockOf(received, name) {
  if (typeof received !== 'function' || received._isMockFunction !== true) {
    throw new TypeError(`${name}: ${show(received)} is not a spy or a call to a spy`);
  }
  return received.mock;
}

const ordinal = (n) => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;

function thrownBy(received, fromPromise) {
  if (fromPromise) return { threw: true, value: received };
  if (typeof received !== 'function') throw new TypeError(`toThrow: ${show(received)} must be a function`);
  try {
    received();
    return { threw: false };
  } catch (e) {
    return { threw: true, value: e };
  }
}

function hasPath(obj, path) {
  const parts = Array.isArray(path)
    ? path
    : String(path)
        .replace(/\[(\w+)\]/g, '.$1')
        .split('.')
        .filter((p) => p !== '');
  let v = obj;
  for (const part of parts) {
    if (v === null || v === undefined) return { has: false };
    if (!(part in Object(v))) return { has: false };
    v = v[part];
  }
  return { has: true, value: v };
}

const builtins = {
  toBe(received, expected) {
    return { pass: Object.is(received, expected), message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be ${show(expected)} // Object.is equality` };
  },
  toEqual(received, expected) {
    const pass = equals(received, expected, [...this.customTesters, iterableEquality]);
    return { pass, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to deeply equal ${show(expected)}\n\n${diff(expected, received)}` };
  },
  toMatchObject(received, expected) {
    const pass = equals(received, expected, [...this.customTesters, iterableEquality, subsetEquality]);
    return { pass, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to match object ${show(expected)}\n\n${diff(expected, received)}` };
  },
  toContain(received, item) {
    let pass;
    if (typeof received === 'string') pass = received.includes(String(item));
    else if (received != null && typeof received.contains === 'function' && typeof received.nodeType === 'number') pass = received.contains(item);
    else if (received != null && typeof received[Symbol.iterator] === 'function') pass = Array.from(received).includes(item);
    else throw new TypeError(`toContain: ${show(received)} is not a string or an iterable`);
    return { pass, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to contain ${show(item)}` };
  },
  toContainEqual(received, item) {
    const pass = Array.from(received).some((x) => equals(x, item, [...this.customTesters, iterableEquality]));
    return { pass, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to contain an item equal to ${show(item)}` };
  },
  toHaveLength(received, length) {
    if (received == null || typeof received.length !== 'number') throw new TypeError(`toHaveLength: ${show(received)} has no length`);
    return { pass: received.length === length, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to have a length of ${length} but got ${received.length}` };
  },
  toHaveProperty(received, path, ...value) {
    const r = hasPath(received, path);
    const pass = r.has && (value.length === 0 || equals(r.value, value[0], [...this.customTesters, iterableEquality]));
    return { pass, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to have property ${show(path)}${value.length > 0 ? ` of ${show(value[0])}` : ''}` };
  },
  toMatch(received, expected) {
    if (typeof received !== 'string') throw new TypeError(`toMatch: ${show(received)} is not a string`);
    const pass = typeof expected === 'string' ? received.includes(expected) : expected.test(received);
    return { pass, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to match ${show(expected)}` };
  },
  toBeInstanceOf(received, ctor) {
    return { pass: received instanceof ctor, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be an instance of ${ctor?.name}` };
  },
  toBeTypeOf(received, type) {
    const actual = received === null ? 'object' : typeof received;
    return { pass: actual === type, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be type of ${type}` };
  },
  toBeUndefined(received) {
    return { pass: received === undefined, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be undefined` };
  },
  toBeDefined(received) {
    return { pass: received !== undefined, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be defined` };
  },
  toBeNull(received) {
    return { pass: received === null, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be null` };
  },
  toBeTruthy(received) {
    return { pass: Boolean(received), message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be truthy` };
  },
  toBeFalsy(received) {
    return { pass: !received, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be falsy` };
  },
  toBeGreaterThan(received, n) {
    return { pass: received > n, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be greater than ${show(n)}` };
  },
  toBeGreaterThanOrEqual(received, n) {
    return { pass: received >= n, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be greater than or equal to ${show(n)}` };
  },
  toBeLessThan(received, n) {
    return { pass: received < n, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be less than ${show(n)}` };
  },
  toBeLessThanOrEqual(received, n) {
    return { pass: received <= n, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be less than or equal to ${show(n)}` };
  },
  toBeCloseTo(received, expected, digits = 2) {
    const pass = received === expected || (Number.isFinite(received) && Math.abs(received - expected) < 10 ** -digits / 2);
    return { pass, message: () => `expected ${show(received)} ${this.isNot ? 'not ' : ''}to be close to ${show(expected)} (${digits} digits)` };
  },
  toThrow(received, expected) {
    // `.resolves.not.toThrow()` holds for any resolved value that is not a function.
    if (this.promise === 'resolves' && typeof received !== 'function') {
      return { pass: false, message: () => `expected the promise to throw, it resolved with ${show(received)}` };
    }
    const t = thrownBy(received, this.promise === 'rejects');
    const v = t.value;
    const message = v instanceof Error ? v.message : typeof v?.message === 'string' ? v.message : String(v);
    let pass;
    let what;
    if (!t.threw) {
      pass = false;
      what = 'to throw';
    } else if (expected === undefined) {
      pass = true;
      what = 'to throw';
    } else if (typeof expected === 'string') {
      pass = message.includes(expected);
      what = `to throw an error including ${show(expected)}`;
    } else if (expected instanceof RegExp) {
      pass = expected.test(message);
      what = `to throw an error matching ${expected}`;
    } else if (typeof expected === 'function') {
      pass = v instanceof expected;
      what = `to throw ${expected.name}`;
    } else if (isAsymmetric(expected)) {
      pass = expected.asymmetricMatch(v);
      what = `to throw ${show(expected)}`;
    } else if (expected instanceof Error) {
      // An error instance is compared as an error: name and message, as toEqual compares two errors.
      pass = v instanceof Error && v.name === expected.name && v.message === expected.message;
      what = `to throw ${show(expected)}`;
    } else {
      pass = equals(v, expected, [...this.customTesters, iterableEquality]);
      what = `to throw ${show(expected)}`;
    }
    return {
      pass,
      message: () => `expected ${this.promise === 'rejects' ? 'the promise' : '[Function]'} ${this.isNot ? 'not ' : ''}${what}${t.threw ? `, threw ${show(v)}` : ', and it did not throw'}`,
    };
  },
  toHaveBeenCalled(received) {
    const m = mockOf(received, 'toHaveBeenCalled');
    return { pass: m.calls.length > 0, message: () => `expected spy ${this.isNot ? 'not ' : ''}to be called, called ${m.calls.length} times` };
  },
  toHaveBeenCalledTimes(received, n) {
    const m = mockOf(received, 'toHaveBeenCalledTimes');
    return { pass: m.calls.length === n, message: () => `expected spy ${this.isNot ? 'not ' : ''}to be called ${n} times, called ${m.calls.length} times` };
  },
  toHaveBeenCalledOnce(received) {
    const m = mockOf(received, 'toHaveBeenCalledOnce');
    return { pass: m.calls.length === 1, message: () => `expected spy ${this.isNot ? 'not ' : ''}to be called once, called ${m.calls.length} times` };
  },
  toHaveBeenCalledWith(received, ...args) {
    const m = mockOf(received, 'toHaveBeenCalledWith');
    const pass = m.calls.some((call) => equals(call, args, [...this.customTesters, iterableEquality]));
    return { pass, message: () => `expected spy ${this.isNot ? 'not ' : ''}to be called with ${show(args)}\n\nReceived calls:\n${m.calls.map((c, i) => `  ${ordinal(i + 1)}: ${show(c)}`).join('\n')}` };
  },
};
builtins.toThrowError = builtins.toThrow;

const matchers = { ...builtins };

function run(name, matcher, received, args, isNot, promise) {
  expectState.assertionCalls++;
  const ctx = contextFor(isNot, promise);
  const finish = (result) => {
    if (result === undefined || typeof result.pass !== 'boolean') throw new TypeError(`matcher ${name} returned no { pass, message }`);
    if (result.pass === isNot) {
      const message = typeof result.message === 'function' ? result.message() : result.message;
      throw new AssertionError(message ?? `${name} failed`, { actual: result.actual, expected: result.expected });
    }
  };
  const result = matcher.call(ctx, received, ...args);
  if (result && typeof result.then === 'function') return result.then(finish);
  finish(result);
  return undefined;
}

function makeAssertion(received, isNot, promise) {
  const assertion = {};
  for (const [name, matcher] of Object.entries(matchers)) {
    assertion[name] = (...args) => {
      if (promise === undefined) return run(name, matcher, received, args, isNot, undefined);
      // `.rejects` / `.resolves`: settle first, then match the settled value.
      return Promise.resolve(received).then(
        (value) => {
          if (promise === 'rejects') throw new AssertionError(`expected the promise to reject, it resolved with ${show(value)}`);
          return run(name, matcher, value, args, isNot, promise);
        },
        (error) => {
          if (promise === 'resolves') throw new AssertionError(`expected the promise to resolve, it rejected with ${show(error)}`);
          return run(name, matcher, error, args, isNot, promise);
        },
      );
    };
  }
  return assertion;
}

export function expect(received, message) {
  const base = makeAssertion(received, false, undefined);
  base.not = makeAssertion(received, true, undefined);
  for (const promise of ['resolves', 'rejects']) {
    Object.defineProperty(base, promise, {
      get() {
        const a = makeAssertion(received, false, promise);
        a.not = makeAssertion(received, true, promise);
        return a;
      },
    });
  }
  if (message !== undefined) {
    for (const a of [base, base.not]) {
      for (const name of Object.keys(matchers)) {
        const inner = a[name];
        a[name] = (...args) => {
          try {
            const r = inner(...args);
            if (r && typeof r.then === 'function') return r.catch((e) => Promise.reject(prefix(e, message)));
            return r;
          } catch (e) {
            throw prefix(e, message);
          }
        };
      }
    }
  }
  return base;
}

function prefix(error, message) {
  if (error instanceof Error) error.message = `${message}: ${error.message}`;
  return error;
}

/** The six asymmetric matchers the suites use: any, anything, objectContaining, arrayContaining, stringContaining, stringMatching. */
class Asymmetric {
  constructor(sample) {
    this.sample = sample;
    this.$$typeof = ASYMMETRIC;
  }
}

class Any extends Asymmetric {
  asymmetricMatch(other) {
    const s = this.sample;
    if (s === String) return typeof other === 'string' || other instanceof String;
    if (s === Number) return typeof other === 'number' || other instanceof Number;
    if (s === Boolean) return typeof other === 'boolean' || other instanceof Boolean;
    if (s === BigInt) return typeof other === 'bigint';
    if (s === Symbol) return typeof other === 'symbol';
    if (s === Function) return typeof other === 'function';
    if (s === Object) return typeof other === 'object' && other !== null;
    return other instanceof s;
  }
  toAsymmetricMatcher() {
    return `Any<${this.sample?.name}>`;
  }
}

class Anything extends Asymmetric {
  asymmetricMatch(other) {
    return other !== null && other !== undefined;
  }
  toAsymmetricMatcher() {
    return 'Anything';
  }
}

class ObjectContaining extends Asymmetric {
  asymmetricMatch(other) {
    if (other === null || other === undefined) return false;
    return Object.keys(this.sample).every((k) => k in Object(other) && equals(this.sample[k], other[k], [iterableEquality]));
  }
  toAsymmetricMatcher() {
    return `ObjectContaining ${show(this.sample)}`;
  }
}

class ArrayContaining extends Asymmetric {
  asymmetricMatch(other) {
    return Array.isArray(other) && this.sample.every((x) => other.some((y) => equals(x, y, [iterableEquality])));
  }
  toAsymmetricMatcher() {
    return `ArrayContaining ${show(this.sample)}`;
  }
}

class StringContaining extends Asymmetric {
  asymmetricMatch(other) {
    return typeof other === 'string' && other.includes(this.sample);
  }
  toAsymmetricMatcher() {
    return `StringContaining ${show(this.sample)}`;
  }
}

class StringMatching extends Asymmetric {
  asymmetricMatch(other) {
    const re = typeof this.sample === 'string' ? new RegExp(this.sample) : this.sample;
    return typeof other === 'string' && re.test(other);
  }
  toAsymmetricMatcher() {
    return `StringMatching ${show(this.sample)}`;
  }
}

expect.any = (ctor) => new Any(ctor);
expect.anything = () => new Anything();
expect.objectContaining = (o) => new ObjectContaining(o);
expect.arrayContaining = (a) => new ArrayContaining(a);
expect.stringContaining = (s) => new StringContaining(s);
expect.stringMatching = (s) => new StringMatching(s);
expect.extend = (more) => {
  Object.assign(matchers, more);
};
expect.unreachable = (message) => {
  throw new AssertionError(`expected not to be reached${message ? `: ${message}` : ''}`);
};
