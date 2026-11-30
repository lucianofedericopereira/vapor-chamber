/**
 * `vi`: spies, global and env stubs, the fake clock, `waitFor`, `resetModules`,
 * and module mocks. A mock registration names the file that wrote it, so a
 * relative path resolves from there; the import hook in cli.mjs answers from
 * the registry before the module is fetched.
 */

const HOST = Symbol.for('vc-test.host');
const host = () => globalThis[HOST];

/* -------------------------------------------------------------------------- */
/* Spies                                                                      */
/* -------------------------------------------------------------------------- */

// One restore per spy, run at most once: mockRestore() takes it out of here,
// so restoreAllMocks() cannot write a stale original back (docs/vc-test.md).
const RESTORES = new Set();
let callOrder = 0;

function isConstructable(fn) {
  if (typeof fn !== 'function') return false;
  if (!fn.prototype && !/^class\b/.test(Function.prototype.toString.call(fn))) return false;
  try {
    Reflect.construct(String, [], fn);
    return true;
  } catch {
    return false;
  }
}

/** A mock function. `mock` holds what the suites read: `calls`, `contexts`, `invocationCallOrder`. */
function createMock({ implementation, original, restore }) {
  const state = { calls: [], contexts: [], invocationCallOrder: [] };
  let impl = implementation;
  let onces = [];
  let restoreFn = restore;

  const mock = function (...args) {
    state.calls.push(args);
    state.contexts.push(this);
    state.invocationCallOrder.push(++callOrder);
    const fn = onces.length > 0 ? onces.shift() : (impl ?? original);
    // Called with `new`, as a stubbed global class is (`new WebSocket()`).
    if (new.target) {
      const value = fn === undefined ? this : isConstructable(fn) ? Reflect.construct(fn, args, new.target) : fn.apply(this, args);
      return value !== null && (typeof value === 'object' || typeof value === 'function') ? value : this;
    }
    return fn === undefined ? undefined : fn.apply(this, args);
  };

  const clear = () => {
    for (const k of Object.keys(state)) state[k].length = 0;
  };

  Object.defineProperties(mock, {
    _isMockFunction: { value: true },
    mock: { get: () => state },
    name: { value: original?.name ?? 'spy', configurable: true },
  });
  Object.assign(mock, {
    mockClear() {
      clear();
      return mock;
    },
    mockReset() {
      clear();
      impl = implementation;
      onces = [];
      return mock;
    },
    mockRestore() {
      mock.mockReset();
      if (restoreFn !== undefined) {
        RESTORES.delete(restoreFn);
        const r = restoreFn;
        restoreFn = undefined;
        r();
      }
      return mock;
    },
    mockImplementation(fn) {
      impl = fn;
      return mock;
    },
    mockImplementationOnce(fn) {
      onces.push(fn);
      return mock;
    },
    mockReturnValue: (v) => mock.mockImplementation(() => v),
    mockResolvedValue: (v) => mock.mockImplementation(() => Promise.resolve(v)),
    mockResolvedValueOnce: (v) => mock.mockImplementationOnce(() => Promise.resolve(v)),
    mockRejectedValue: (v) => mock.mockImplementation(() => Promise.reject(v)),
    mockRejectedValueOnce: (v) => mock.mockImplementationOnce(() => Promise.reject(v)),
  });
  // `using spy = vi.spyOn(...)` restores the spy when the block ends.
  mock[Symbol.dispose] = () => mock.mockRestore();
  if (restoreFn !== undefined) RESTORES.add(restoreFn);
  return mock;
}

function fn(implementation) {
  return createMock({ implementation });
}

function findDescriptor(obj, key) {
  let o = obj;
  while (o !== null && o !== undefined) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d) return { descriptor: d, own: o === obj };
    o = Object.getPrototypeOf(o);
  }
  return { descriptor: undefined, own: false };
}

function spyOn(obj, key, accessType) {
  if (obj === null || obj === undefined) throw new TypeError(`vi.spyOn: cannot spy on ${key} of ${obj}`);
  if (accessType !== undefined) throw new Error(`vc-test: vi.spyOn(obj, key, '${accessType}') is not built: no test spies on a getter or setter`);
  const { descriptor, own } = findDescriptor(obj, key);
  if (descriptor === undefined) throw new TypeError(`vi.spyOn: ${String(key)} does not exist`);
  const restore = () => {
    if (own) Object.defineProperty(obj, key, descriptor);
    else delete obj[key];
  };
  const original = obj[key];
  if (typeof original !== 'function') throw new TypeError(`vi.spyOn: ${String(key)} is not a function`);
  if (original._isMockFunction) return original;
  const spy = createMock({ original, restore });
  Object.defineProperty(obj, key, {
    value: spy,
    writable: true,
    configurable: true,
    enumerable: descriptor.enumerable ?? true,
  });
  return spy;
}

/* -------------------------------------------------------------------------- */
/* Global and env stubs                                                       */
/* -------------------------------------------------------------------------- */

const GLOBALS = new Map();
const ENVS = new Map();

function stubGlobal(name, value) {
  if (!GLOBALS.has(name)) GLOBALS.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
  return vi;
}

function unstubAllGlobals() {
  for (const [name, descriptor] of [...GLOBALS].reverse()) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.defineProperty(globalThis, name, descriptor);
  }
  GLOBALS.clear();
  return vi;
}

function stubEnv(name, value) {
  const env = process.env;
  if (!ENVS.has(name)) ENVS.set(name, Object.hasOwn(env, name) ? { value: env[name] } : undefined);
  if (value === undefined) delete env[name];
  else env[name] = typeof value === 'boolean' ? (value ? '1' : '') : String(value);
  return vi;
}

function unstubAllEnvs() {
  for (const [name, saved] of [...ENVS].reverse()) {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved.value;
  }
  ENVS.clear();
  return vi;
}

/* -------------------------------------------------------------------------- */
/* The fake clock                                                             */
/* -------------------------------------------------------------------------- */

// Node's largest delay. A larger one runs after 1 ms, as Node runs it.
const TIMEOUT_MAX = 2 ** 31 - 1;

let clock;

function realOf() {
  return host().real;
}

/** Which of two timers runs first: due time, then an immediate before any other timer, then creation order. */
function before(a, b) {
  if (a.callAt !== b.callAt) return a.callAt < b.callAt;
  if ((a.kind === 'immediate') !== (b.kind === 'immediate')) return a.kind === 'immediate';
  return a.id < b.id;
}

/** The next due timer at or before `limit`. A scan, not a heap: no stored order can go stale. */
function nextDue(limit) {
  let best;
  for (const t of clock.timers.values()) {
    if (t.callAt <= limit && (best === undefined || before(t, best))) best = t;
  }
  return best;
}

/** Runs one timer. A throw is returned, not raised, so the timers due after it still run. */
function fire(timer) {
  clock.now = timer.callAt;
  if (timer.interval !== undefined) timer.callAt += timer.interval;
  else clock.timers.delete(timer.id);
  clock.duringTick = true;
  try {
    if (timer.kind === 'raf') timer.fn(clock.now - clock.start);
    else timer.fn(...timer.args);
    return undefined;
  } catch (e) {
    return e;
  } finally {
    clock.duringTick = false;
  }
}

/** The loop limit's error, naming where the timer still due was created. */
function loopLimitError() {
  const next = nextDue(Number.POSITIVE_INFINITY);
  const where = next?.origin?.stack?.split('\n').slice(2, 4).join('\n') ?? '';
  return new Error(`Aborting after running ${clock.loopLimit} timers, assuming an infinite loop! The next timer was created at:\n${where}`);
}

function handleOf(timer) {
  if (!clock.objectHandles) return timer.id;
  const handle = {
    ref: () => handle,
    unref: () => handle,
    hasRef: () => true,
    refresh: () => {
      if (clock.timers.get(timer.id) === timer) timer.callAt = clock.now + timer.delay;
      return handle;
    },
    [Symbol.toPrimitive]: () => timer.id,
  };
  return handle;
}

function idOf(handle) {
  if (handle === null || handle === undefined) return undefined;
  if (typeof handle === 'object') return handle[Symbol.toPrimitive]?.();
  return Number(handle);
}

function addTimer(kind, fnArg, delayArg, args, repeat) {
  if (typeof fnArg !== 'function') throw new TypeError(`The "callback" argument must be of type function. Received ${String(fnArg)}`);
  let delay = Number(delayArg);
  if (!(delay >= 0)) delay = 0;
  if (delay > TIMEOUT_MAX) delay = 1;
  delay = Math.trunc(delay);
  // An interval below 1 ms would run every repetition at one instant.
  if (repeat && delay < 1) delay = 1;
  // A 0 ms timer set while a timer runs is due 1 ms later, so a timer that
  // re-arms itself at 0 cannot hold one advance forever.
  const due = clock.now + (delay || (clock.duringTick ? 1 : 0));
  const timer = { id: clock.nextId++, kind, fn: fnArg, args, delay, callAt: due, interval: repeat ? delay : undefined, origin: new Error('timer created') };
  clock.timers.set(timer.id, timer);
  return timer;
}

function makeFakeDate(RealDate) {
  function FakeDate(...args) {
    if (!new.target) return new RealDate(clock.now).toString();
    return args.length === 0 ? new RealDate(clock.now) : new RealDate(...args);
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = () => clock.now;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  Object.defineProperty(FakeDate, 'name', { value: 'Date' });
  return FakeDate;
}

const FAKEABLE = [
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'Date',
  'performance',
  'hrtime',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
];

function useFakeTimers(config = {}) {
  if (clock !== undefined) useRealTimers();
  const real = realOf();
  const now = config.now === undefined ? real.Date.now() : +config.now;
  const toFake = new Set(config.toFake ?? FAKEABLE);
  // Node's timers return an object with ref/unref/refresh; a DOM's return a number.
  const probe = globalThis.setTimeout(() => {}, 0);
  const objectHandles = typeof probe === 'object';
  globalThis.clearTimeout(probe);
  clock = { now, start: now, nextId: 1, timers: new Map(), saved: new Map(), objectHandles, loopLimit: config.loopLimit ?? 10_000, dateOnly: false };

  const replace = (name, value) => {
    if (!(name in globalThis)) return;
    clock.saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
  };
  const clear = (handle) => {
    const id = idOf(handle);
    if (id !== undefined) clock.timers.delete(id);
  };

  if (toFake.has('setTimeout')) replace('setTimeout', (f, d, ...a) => handleOf(addTimer('timeout', f, d, a, false)));
  if (toFake.has('clearTimeout')) replace('clearTimeout', clear);
  if (toFake.has('setInterval')) replace('setInterval', (f, d, ...a) => handleOf(addTimer('interval', f, d, a, true)));
  if (toFake.has('clearInterval')) replace('clearInterval', clear);
  if (toFake.has('setImmediate')) replace('setImmediate', (f, ...a) => handleOf(addTimer('immediate', f, 0, a, false)));
  if (toFake.has('clearImmediate')) replace('clearImmediate', clear);
  if (toFake.has('Date')) replace('Date', makeFakeDate(real.Date));
  if (toFake.has('requestAnimationFrame')) {
    replace('requestAnimationFrame', (f) => {
      const t = addTimer('raf', f, 16 - ((clock.now - clock.start) % 16), [], false);
      return t.id;
    });
  }
  if (toFake.has('cancelAnimationFrame')) replace('cancelAnimationFrame', clear);
  if (toFake.has('requestIdleCallback')) replace('requestIdleCallback', (f, options) => addTimer('idle', f, options?.timeout ?? 1, [{ didTimeout: false, timeRemaining: () => 50 }], false).id);
  if (toFake.has('cancelIdleCallback')) replace('cancelIdleCallback', clear);
  if (toFake.has('performance') && globalThis.performance) {
    clock.savedPerformanceNow = Object.getOwnPropertyDescriptor(globalThis.performance, 'now');
    Object.defineProperty(globalThis.performance, 'now', { value: () => clock.now - clock.start, writable: true, configurable: true });
  }
  if (toFake.has('hrtime') && typeof process !== 'undefined') {
    clock.savedHrtime = process.hrtime;
    const hr = (prev) => {
      const ns = BigInt(Math.round((clock.now - clock.start) * 1e6));
      const sec = Number(ns / 1_000_000_000n);
      const nsec = Number(ns % 1_000_000_000n);
      if (!prev) return [sec, nsec];
      let s = sec - prev[0];
      let n = nsec - prev[1];
      if (n < 0) {
        s -= 1;
        n += 1e9;
      }
      return [s, n];
    };
    hr.bigint = () => BigInt(Math.round((clock.now - clock.start) * 1e6));
    process.hrtime = hr;
  }
  return vi;
}

function useRealTimers() {
  if (clock === undefined) return vi;
  for (const [name, descriptor] of clock.saved) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.defineProperty(globalThis, name, descriptor);
  }
  if ('savedPerformanceNow' in clock) {
    if (clock.savedPerformanceNow === undefined) delete globalThis.performance.now;
    else Object.defineProperty(globalThis.performance, 'now', clock.savedPerformanceNow);
  }
  if (clock.savedHrtime !== undefined) process.hrtime = clock.savedHrtime;
  clock = undefined;
  return vi;
}

function requireClock(name) {
  if (clock === undefined || clock.dateOnly) throw new Error(`vi.${name}: timers are not mocked. Call vi.useFakeTimers() first`);
}

/** A real macrotask: promise chains and real I/O settle before the next timer. */
function yieldReal() {
  return new Promise((resolve) => realOf().setTimeout(resolve, 0));
}

// Every advance runs each due timer even when one throws, and raises the
// first throw once the clock has reached its target.

function advanceTimersByTime(ms) {
  requireClock('advanceTimersByTime');
  const target = clock.now + ms;
  let first;
  for (let t = nextDue(target); t !== undefined; t = nextDue(target)) {
    const e = fire(t);
    first ??= e;
  }
  clock.now = target;
  if (first !== undefined) throw first;
  return vi;
}

async function advanceTimersByTimeAsync(ms) {
  requireClock('advanceTimersByTimeAsync');
  const target = clock.now + ms;
  let first;
  await yieldReal();
  for (let t = nextDue(target); t !== undefined; t = nextDue(target)) {
    const e = fire(t);
    first ??= e;
    await yieldReal();
    if (clock === undefined) break;
  }
  if (clock !== undefined) clock.now = target;
  if (first !== undefined) throw first;
  return vi;
}

async function runAllTimersAsync() {
  requireClock('runAllTimersAsync');
  let first;
  await yieldReal();
  for (let i = 0; i < clock.loopLimit; i++) {
    const t = nextDue(Number.POSITIVE_INFINITY);
    if (t === undefined) {
      if (first !== undefined) throw first;
      return vi;
    }
    const e = fire(t);
    first ??= e;
    await yieldReal();
    if (clock === undefined) break;
  }
  if (first !== undefined) throw first;
  if (clock === undefined) return vi;
  throw loopLimitError();
}

function setSystemTime(time) {
  const ms = time instanceof Date ? time.getTime() : typeof time === 'string' ? new (realOf().Date)(time).getTime() : Number(time);
  if (clock !== undefined && !clock.dateOnly) {
    clock.now = ms;
    return vi;
  }
  // Without fake timers only Date is mocked, frozen at the time given.
  if (clock === undefined) {
    clock = { now: ms, start: ms, nextId: 1, timers: new Map(), saved: new Map(), dateOnly: true };
    clock.saved.set('Date', Object.getOwnPropertyDescriptor(globalThis, 'Date'));
    Object.defineProperty(globalThis, 'Date', { value: makeFakeDate(realOf().Date), writable: true, configurable: true, enumerable: false });
  } else clock.now = ms;
  return vi;
}

/* -------------------------------------------------------------------------- */
/* Waiting                                                                    */
/* -------------------------------------------------------------------------- */

function waitFor(callback, options = {}) {
  const { timeout = 1000, interval = 50 } = typeof options === 'number' ? { timeout: options } : options;
  const real = realOf();
  return new Promise((resolve, reject) => {
    let last;
    let done = false;
    const finish = (ok, value) => {
      if (done) return;
      done = true;
      real.clearTimeout(timer);
      real.clearInterval(poll);
      ok ? resolve(value) : reject(value);
    };
    const timer = real.setTimeout(() => finish(false, last ?? new Error('Timed out in waitFor!')), timeout);
    const check = () => {
      if (clock !== undefined && !clock.dateOnly) advanceTimersByTime(interval);
      try {
        const r = callback();
        if (r && typeof r.then === 'function') {
          r.then(
            (v) => finish(true, v),
            (e) => {
              last = e;
            },
          );
        } else finish(true, r);
      } catch (e) {
        last = e;
      }
    };
    const poll = real.setInterval(check, interval);
    check();
  });
}

/* -------------------------------------------------------------------------- */
/* Modules                                                                    */
/* -------------------------------------------------------------------------- */

const notYet = (name) => () => {
  throw new Error(`vc-test: vi.${name} is not built yet (docs/vc-test.md, Scope)`);
};

/** This file's mock registry, or a failure that names the missing runner. */
function mocks() {
  const registry = host()?.mocks;
  if (registry === undefined) throw new Error('vc-test: vi.mock is only available inside a test file');
  return registry;
}

function registerMock(spec, factory) {
  mocks().register(spec, factory, host().currentImporter);
  return vi;
}

// Only what the two suites call (docs/vc-test.md, Scope). A name not here is
// undefined, so a test that needs it fails by that name.
export const vi = {
  fn,
  spyOn,
  restoreAllMocks() {
    for (const r of [...RESTORES]) r();
    RESTORES.clear();
    return vi;
  },
  stubGlobal,
  unstubAllGlobals,
  stubEnv,
  unstubAllEnvs,
  useFakeTimers,
  useRealTimers,
  advanceTimersByTime,
  advanceTimersByTimeAsync,
  runAllTimersAsync,
  getTimerCount: () => (clock === undefined ? 0 : clock.timers.size),
  setSystemTime,
  waitFor,
  resetModules() {
    host().resetModules();
    return vi;
  },
  hoisted: (factory) => factory(),
  mock: registerMock,
  unmock(spec) {
    mocks().unmock(spec, host().currentImporter);
    return vi;
  },
  doMock: registerMock,
  doUnmock(spec) {
    mocks().unmock(spec, host().currentImporter);
    return vi;
  },
  importActual: (spec) => host().importActual(spec),
};

/** Called by the runtime between tests and at the end of a file. */
export function _teardownFile() {
  vi.restoreAllMocks();
  unstubAllGlobals();
  unstubAllEnvs();
  useRealTimers();
}
