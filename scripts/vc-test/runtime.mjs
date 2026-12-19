/**
 * What a test file gets when it imports `vitest` under vc-test.
 *
 * The CLI aliases the specifier `vitest` to this file, and Vite's module
 * runner evaluates it once per test file, together with the setup files, so
 * the setup file's hooks and matchers land on the same instance as the file's
 * own. The CLI reaches the collected tree through the host object it puts on
 * `globalThis` before the file is imported.
 */
import { format } from 'node:util';
import { expect, expectState } from './expect.mjs';
import { formatTitle, inspect, stringify } from './format.mjs';
import { _teardownFile, vi } from './vi.mjs';

const HOST = Symbol.for('vc-test.host');
const host = globalThis[HOST];
if (host === undefined) throw new Error('vc-test: the runtime was imported outside a vc-test run');

class Skip extends Error {}

function makeSuite(name, parent, mode = 'run') {
  return { type: 'suite', name, parent, mode, children: [], factory: undefined, hooks: { beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] } };
}

const root = makeSuite('', undefined);
let current = root;
let collecting = true;
let running;

/* -------------------------------------------------------------------------- */
/* Console                                                                    */
/* -------------------------------------------------------------------------- */

/*
 * The config's `onConsoleLog` and `silent` (docs/vc-test.md, Scope). A log is
 * offered to `onConsoleLog` first; false drops it. `silent: true` drops every
 * log. `silent: 'passed-only'` holds a running test's logs and prints them only
 * if the test fails - hooks included, since they run before the status is
 * decided. A log outside a test (module load, beforeAll) prints at once.
 */
let consoleSink;
const consoleBuffer = [];

function writeRaw(type, args) {
  const method = typeof consoleSink[type] === 'function' ? type : 'log';
  consoleSink[method](...args);
}

function writeConsole(type, args) {
  const text = format(...args);
  if (typeof host.onConsoleLog === 'function' && host.onConsoleLog(text, type) === false) return;
  if (host.silent === true) return;
  if (host.silent === 'passed-only' && running?.test) {
    consoleBuffer.push([type, args]);
    return;
  }
  writeRaw(type, args);
}

function flushConsole(passed) {
  const held = consoleBuffer.splice(0);
  if (passed) return;
  for (const [type, args] of held) writeRaw(type, args);
}

/** Installed by the CLI after this module loads, before the setup and test files. */
export function _installConsole(sink, options) {
  consoleSink = sink;
  host.onConsoleLog = options.onConsoleLog;
  host.silent = options.silent;
  // Every method the Node console has, or a library that logs through one
  // this object lacks (Vite's logger, a dev server) fails where it used to run.
  const filtered = new Set(['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'dirxml', 'table', 'group', 'groupCollapsed']);
  const console = { Console: consoleSink.constructor };
  for (const method of Object.getOwnPropertyNames(Object.getPrototypeOf(consoleSink))) {
    if (method === 'constructor' || typeof consoleSink[method] !== 'function') continue;
    console[method] = (...args) => (filtered.has(method) ? writeConsole(method, args) : writeRaw(method, args));
  }
  globalThis.console = console;
}

/* -------------------------------------------------------------------------- */
/* Registration                                                               */
/* -------------------------------------------------------------------------- */

function parseArgs(a, b, c) {
  // (name, fn, timeout | options) or (name, options, fn)
  if (typeof b === 'function') return { fn: b, options: typeof c === 'number' ? { timeout: c } : (c ?? {}) };
  if (b !== null && typeof b === 'object') return { fn: c, options: b };
  return { fn: undefined, options: {} };
}

function nameOf(n) {
  return typeof n === 'function' ? n.name : String(n);
}

function addTest(name, fn, options, mode, extra = {}) {
  if (!collecting) throw new Error(`vc-test: test "${name}" was registered while tests were running`);
  const m = options.skip ? 'skip' : options.only ? 'only' : options.todo ? 'todo' : mode;
  current.children.push({ type: 'test', name: nameOf(name), parent: current, fn, mode: fn === undefined && m === 'run' ? 'todo' : m, fails: options.fails === true || extra.fails === true, timeout: options.timeout, fixtures: extra.fixtures });
}

/** A wrapper around a test function, carrying the wrapped function's fixture names. */
function wrap(fn, wrapper) {
  if (fn === undefined) return undefined;
  wrapper[FIXTURES] = fixtureNames(fn);
  return wrapper;
}

function addSuite(name, factory, options, mode) {
  const m = options.skip ? 'skip' : options.only ? 'only' : options.todo ? 'todo' : mode;
  const suite = makeSuite(nameOf(name), current, m);
  suite.factory = factory;
  current.children.push(suite);
}

function rowsOf(table) {
  return table.map((row) => (Array.isArray(row) ? row : [row]));
}

function makeTestApi(mode = 'run', extra = {}) {
  const api = (name, a, b) => {
    const { fn, options } = parseArgs(name, a, b);
    addTest(name, fn, options, mode, extra);
  };
  api.each =
    (table) =>
    (name, a, b) => {
      const { fn, options } = parseArgs(name, a, b);
      for (const [i, args] of rowsOf(table).entries()) addTest(formatTitle(nameOf(name), args, i), fn && (() => fn(...args)), options, mode, extra);
    };
  // `it.for` hands the row first and the context second.
  api.for =
    (table) =>
    (name, a, b) => {
      const { fn, options } = parseArgs(name, a, b);
      for (const [i, row] of table.entries()) addTest(formatTitle(nameOf(name), Array.isArray(row) ? row : [row], i), wrap(fn, (ctx) => fn(row, ctx)), options, mode, extra);
    };
  Object.defineProperty(api, 'skip', { get: () => makeTestApi('skip', extra) });
  Object.defineProperty(api, 'only', { get: () => makeTestApi('only', extra) });
  Object.defineProperty(api, 'fails', { get: () => makeTestApi(mode, { ...extra, fails: true }) });
  api.todo = (name) => addTest(name, undefined, {}, 'todo', extra);
  api.skipIf = (condition) => (condition ? makeTestApi('skip', extra) : api);
  api.extend = (nameOrFixtures, factory) => {
    const more = typeof nameOrFixtures === 'string' ? { [nameOrFixtures]: { kind: 'value', factory } } : Object.fromEntries(Object.entries(nameOrFixtures).map(([k, v]) => [k, typeof v === 'function' ? { kind: 'use', factory: v } : { kind: 'static', value: v }]));
    return makeTestApi(mode, { ...extra, fixtures: { ...(extra.fixtures ?? {}), ...more } });
  };
  return api;
}

function makeSuiteApi(mode = 'run') {
  const api = (name, a, b) => {
    const { fn, options } = parseArgs(name, a, b);
    addSuite(name, fn, options, mode);
  };
  api.each =
    (table) =>
    (name, a, b) => {
      const { fn, options } = parseArgs(name, a, b);
      for (const [i, args] of rowsOf(table).entries()) addSuite(formatTitle(nameOf(name), args, i), fn && (() => fn(...args)), options, mode);
    };
  Object.defineProperty(api, 'skip', { get: () => makeSuiteApi('skip') });
  Object.defineProperty(api, 'only', { get: () => makeSuiteApi('only') });
  api.todo = (name) => addSuite(name, undefined, {}, 'todo');
  api.skipIf = (condition) => (condition ? makeSuiteApi('skip') : api);
  return api;
}

const hook = (kind) => (fn) => {
  (running?.suite ?? current).hooks[kind].push(fn);
};

/** Vitest's TestRunner, as far as the suite reads it: one file's collected hooks. */
export const TestRunner = {
  getSuiteHooks(suite) {
    return suite.hooks;
  },
};

export const test = makeTestApi();
export const it = test;
export const describe = makeSuiteApi();
export const suite = describe;
export const beforeAll = hook('beforeAll');
export const afterAll = hook('afterAll');
export const beforeEach = hook('beforeEach');
export const afterEach = hook('afterEach');
export const inject = (key) => host.provided[key];
export const chai = { util: { inspect: (v) => inspect(v, { truncate: chai.config.truncateThreshold }) }, config: { truncateThreshold: 40 } };
export { expect, vi };

// Type-level assertions: tsc checks them (tsconfig.tests.json); at run time they do nothing.
const typeChain = new Proxy(() => {}, { get: () => typeChain, apply: () => typeChain });
export const expectTypeOf = () => typeChain;
export const assertType = () => {};

/* -------------------------------------------------------------------------- */
/* Running                                                                    */
/* -------------------------------------------------------------------------- */

async function collect(suite) {
  const saved = current;
  current = suite;
  try {
    if (suite.factory) await suite.factory();
  } finally {
    current = saved;
  }
  for (const child of suite.children) if (child.type === 'suite') await collect(child);
}

function markOnly(suite) {
  // True if this suite holds an `.only` somewhere; everything off those paths is skipped.
  let has = false;
  for (const child of suite.children) {
    if (child.mode === 'only') has = true;
    else if (child.type === 'suite' && markOnly(child)) has = true;
  }
  return has;
}

function applyOnly(suite, inOnly) {
  const anyOnly = markOnly(suite);
  for (const child of suite.children) {
    const here = inOnly || child.mode === 'only';
    if (child.type === 'suite') {
      if (here || markOnly(child)) applyOnly(child, here && !markOnly(child));
      else child.mode = 'skip';
    } else if (anyOnly && !here) child.mode = 'skip';
  }
}

function ancestors(node) {
  const names = [];
  for (let s = node.parent; s !== undefined && s !== root; s = s.parent) names.unshift(s.name);
  return names;
}

function chain(node) {
  const suites = [];
  for (let s = node.parent; s !== undefined; s = s.parent) suites.unshift(s);
  return suites;
}

const FIXTURES = Symbol('vc-test.fixtures');

/**
 * The fixture names a function destructures from its context, parsed once and
 * cached on the function (Playwright's `fixtureParameterNames`). A wrapper
 * carries the names of the function it wraps (`wrap`).
 */
function fixtureNames(fn) {
  if (fn[FIXTURES] === undefined) fn[FIXTURES] = parseFixtureNames(fn);
  return fn[FIXTURES];
}

/**
 * The first `{ ... }` among the parameters, at any position: `it.for` passes
 * the context second. Comments are removed first, and a rest property is an
 * error, since it hides which fixtures the function uses.
 */
function parseFixtureNames(fn) {
  const src = Function.prototype.toString
    .call(fn)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/^async\s*/, '');
  let params;
  if (src.startsWith('(') || src.startsWith('function')) {
    const open = src.indexOf('(');
    let depth = 0;
    let end = open;
    for (; end < src.length; end++) {
      if (src[end] === '(') depth++;
      else if (src[end] === ')' && --depth === 0) break;
    }
    params = src.slice(open + 1, end);
  } else params = src.slice(0, src.indexOf('=>'));
  const start = params.indexOf('{');
  if (start === -1) return [];
  let depth = 0;
  let end = start;
  for (; end < params.length; end++) {
    if (params[end] === '{') depth++;
    else if (params[end] === '}' && --depth === 0) break;
  }
  const names = [];
  let level = 0;
  let token = '';
  for (const ch of params.slice(start + 1, end)) {
    if (ch === '{' || ch === '[') level++;
    else if (ch === '}' || ch === ']') level--;
    if (ch === ',' && level === 0) {
      names.push(token);
      token = '';
    } else token += ch;
  }
  names.push(token);
  const trimmed = names.map((s) => s.trim()).filter((s) => s !== '');
  const rest = trimmed.find((s) => s.startsWith('...'));
  if (rest !== undefined) throw new Error(`vc-test: rest property "${rest}" in a fixture parameter: list each fixture the function uses`);
  return trimmed.map((s) => s.split(/[:=\s]/)[0]);
}

async function withTimeout(promise, ms, what) {
  if (!ms || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = host.real.setTimeout(() => reject(new Error(`${what} timed out in ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    host.real.clearTimeout(timer);
  }
}

async function runTest(t, results, filepath) {
  const fullName = [...ancestors(t), t.name].join(' ');
  // A Crucible worker's --filter (crucible.mjs): a test it leaves out has no record.
  if (host.accepts && !host.accepts(ancestors(t), t.name)) return;
  const record = { ancestorTitles: ancestors(t), fullName, title: t.name, status: 'skipped', duration: 0, failureMessages: [] };
  results.push(record);
  if (t.mode === 'skip') return;
  if (t.mode === 'todo') {
    record.status = 'todo';
    return;
  }
  if (host.namePattern && !host.namePattern.test(fullName)) return;

  const task = { type: 'test', name: t.name, mode: 'run', file: root, suite: t.parent, result: { state: 'run', errors: [] }, meta: {} };
  running = { test: task, suite: t.parent };
  const errors = task.result.errors;
  const fail = (e) => {
    if (e instanceof Skip) return;
    errors.push(e instanceof Error ? e : new Error(stringify(e)));
  };
  const context = {
    task,
    expect,
    skip: (note) => {
      task.result.state = 'skip';
      throw new Skip(note ?? 'skipped');
    },
  };
  // A Crucible worker writes the test's start, and takes coverage, here (crucible.mjs).
  await host.onTestStart?.(record);
  const started = host.real.now();
  const cleanups = [];
  host.beforeEachTry();
  expectState.assertionCalls = 0;
  host.currentTest = fullName;

  const suites = chain(t);
  let ranBefore = true;
  for (const s of suites) {
    for (const h of s.hooks.beforeEach) {
      try {
        const r = await withTimeout(Promise.resolve(h(context)), host.hookTimeout, 'beforeEach hook');
        if (typeof r === 'function') cleanups.unshift(r);
      } catch (e) {
        fail(e);
        ranBefore = false;
        break;
      }
    }
    if (!ranBefore) break;
  }

  const teardowns = [];
  if (ranBefore && task.result.state !== 'skip') {
    try {
      // Depth-first: a fixture's own factory may destructure other fixtures,
      // which resolve first. `path` is the chain being resolved, so a cycle
      // is an error that names it.
      const resolveFixture = async (name, path) => {
        const f = t.fixtures[name];
        if (f === undefined || Object.hasOwn(context, name)) return;
        if (path.includes(name)) throw new Error(`vc-test: fixtures ${[...path, name].join(' -> ')} form a dependency cycle`);
        if (f.kind !== 'static') for (const dep of fixtureNames(f.factory)) await resolveFixture(dep, [...path, name]);
        if (f.kind === 'static') context[name] = f.value;
        else if (f.kind === 'value') context[name] = await f.factory(context);
        else {
          // The `use` form: the value is ready when the factory calls use(),
          // and its teardown is the rest of the factory, run after the test.
          let release;
          let used = false;
          await new Promise((resolve, reject) => {
            const done = Promise.resolve(
              f.factory(context, async (value) => {
                if (used) throw new Error(`vc-test: fixture "${name}" called use() a second time`);
                used = true;
                context[name] = value;
                resolve();
                await new Promise((r) => {
                  release = r;
                });
              }),
            ).then(() => {
              if (!used) throw new Error(`vc-test: fixture "${name}" returned without calling use()`);
            });
            done.catch(reject);
            teardowns.unshift(async () => {
              release?.();
              await done;
            });
          });
        }
      };
      for (const name of t.fixtures ? fixtureNames(t.fn) : []) await resolveFixture(name, []);
      await withTimeout(Promise.resolve(t.fn(context)), t.timeout ?? host.testTimeout, 'Test');
    } catch (e) {
      if (e instanceof Skip) task.result.state = 'skip';
      else fail(e);
    }
  }

  if (task.result.state !== 'skip') task.result.state = errors.length > 0 ? 'fail' : 'pass';

  for (const s of [...suites].reverse()) {
    for (const h of [...s.hooks.afterEach].reverse()) {
      try {
        await withTimeout(Promise.resolve(h(context)), host.hookTimeout, 'afterEach hook');
      } catch (e) {
        fail(e);
      }
    }
  }
  for (const c of cleanups) {
    try {
      await c();
    } catch (e) {
      fail(e);
    }
  }
  for (const d of teardowns) {
    try {
      await d();
    } catch (e) {
      fail(e);
    }
  }
  if (task.result.state !== 'skip') task.result.state = errors.length > 0 ? 'fail' : 'pass';

  let passed = task.result.state === 'pass';
  if (t.fails && task.result.state !== 'skip') {
    passed = !passed;
    if (!passed) errors.push(new Error('Expect test to fail'));
  }
  record.duration = host.real.now() - started;
  record.status = task.result.state === 'skip' ? 'skipped' : passed ? 'passed' : 'failed';
  record.failureMessages = passed ? [] : errors.map((e) => e.stack || e.message);
  flushConsole(record.status !== 'failed');
  running = undefined;
  host.currentTest = undefined;
  await host.onTestEnd?.(record, errors, expectState.assertionCalls);
}

async function runSuite(suite, results, filepath, fileErrors) {
  const tests = [];
  const allSkipped = (s) => s.children.every((c) => (c.type === 'suite' ? allSkipped(c) : c.mode === 'skip' || c.mode === 'todo'));
  const skipped = suite.mode === 'skip' || suite.mode === 'todo' || allSkipped(suite);
  if (skipped) {
    const mark = (s) => {
      for (const c of s.children) {
        if (c.type === 'suite') mark(c);
        else if (c.mode !== 'todo') c.mode = 'skip';
      }
    };
    if (suite.mode === 'skip' || suite.mode === 'todo') mark(suite);
  }
  let beforeFailed = false;
  if (!skipped) {
    for (const h of suite.hooks.beforeAll) {
      try {
        running = { suite, test: undefined };
        const r = await withTimeout(Promise.resolve(h({ name: suite.name })), host.hookTimeout, 'beforeAll hook');
        if (typeof r === 'function') suite.hooks.afterAll.unshift(r);
      } catch (e) {
        fileErrors.push(e);
        beforeFailed = true;
        break;
      } finally {
        running = undefined;
      }
    }
  }
  for (const child of suite.children) {
    if (beforeFailed) {
      const mark = (n) => {
        if (n.type === 'suite') n.children.forEach(mark);
        else results.push({ ancestorTitles: ancestors(n), fullName: [...ancestors(n), n.name].join(' '), title: n.name, status: 'skipped', duration: 0, failureMessages: [] });
      };
      mark(child);
      continue;
    }
    if (child.type === 'suite') await runSuite(child, results, filepath, fileErrors);
    else await runTest(child, results, filepath);
    tests.push(child);
  }
  if (!skipped) {
    for (const h of [...suite.hooks.afterAll].reverse()) {
      try {
        running = { suite, test: undefined };
        await withTimeout(Promise.resolve(h({ name: suite.name })), host.hookTimeout, 'afterAll hook');
      } catch (e) {
        fileErrors.push(e);
      } finally {
        running = undefined;
      }
    }
  }
}

/** Collect the imported file's tests, run them, and return its results. */
host.runFile = async (filepath) => {
  // The file suite is `task.file`: tests read `task.file.filepath`, and
  // `TestRunner.getSuiteHooks(task.file)` reads its hooks.
  root.filepath = filepath;
  root.name = host.relative(filepath);
  const results = [];
  const fileErrors = [];
  try {
    await collect(root);
  } catch (e) {
    fileErrors.push(e);
    collecting = false;
    return { results, fileErrors };
  }
  collecting = false;
  if (markOnly(root)) applyOnly(root, false);
  await runSuite(root, results, filepath, fileErrors);
  return { results, fileErrors };
};

host.teardownFile = _teardownFile;
host.vi = vi;
