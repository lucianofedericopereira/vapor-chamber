#!/usr/bin/env node
/**
 * vc-test: runs a suite written for Vitest, from the same config file, and
 * writes Vitest's JSON report shape (docs/vc-test.md).
 *
 *     node scripts/vc-test/cli.mjs run [filters...] [-c config] [-t pattern]
 *                                     [--reporter=json --outputFile=report.json]
 *                                     [--shard=M/N] [--last-failed]
 *     node scripts/vc-test/cli.mjs related <changed files...> --run [same options]
 *
 * One Vite server transforms every module. Each test file gets a fresh module
 * runner, so its modules, the runtime and the setup files are evaluated anew
 * for that file, and the globals it changed are put back when it ends.
 */
import { spawn } from 'node:child_process';
import { glob, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Console } from 'node:console';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, matchesGlob as pathMatchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { convert as v8ToIstanbul } from 'ast-v8-to-istanbul';
import { createCoverageMap } from '@vitest/istanbul-lib-coverage';
import * as libReport from '@vitest/istanbul-lib-report';
import { createServer, createServerModuleRunner, parseAst, parseAstAsync } from 'vite';
import {
  createDefaultImportMeta,
  ESModulesEvaluator,
  ssrDynamicImportKey,
  ssrExportAllKey,
  ssrExportNameKey,
  ssrImportKey,
  ssrImportMetaKey,
  ssrModuleExportsKey,
  ssrRolldownRuntimeKey,
} from 'vite/module-runner';
import { createDom } from './dom.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const RUNTIME = resolve(HERE, 'runtime.mjs');
const OWN = new Set(['runtime.mjs', 'expect.mjs', 'equals.mjs', 'format.mjs', 'vi.mjs'].map((f) => resolve(HERE, f)));

/** V8 precise coverage: the session, and each evaluated module's code and map. */
const COVERAGE = { enabled: false, session: undefined, modules: new Map() };

/** One inline sourceMappingURL from Vite's SSR output, decoded. */
function inlineMap(code) {
  const m = /\/\/# sourceMappingURL=data:application\/json;[^,]*,([^\n]+)\s*$/.exec(code);
  if (!m) return undefined;
  try {
    return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                  */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const opts = { command: 'run', filters: [], reporter: 'default', outputFile: undefined, config: undefined, root: process.cwd(), namePattern: undefined, shard: undefined, lastFailed: false, related: [], coverage: false, coverageRaw: undefined, maxWorkers: undefined, fileList: undefined, poolChild: false };
  const args = [...argv];
  if (args[0] === 'run' || args[0] === 'related') opts.command = args.shift();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => inline ?? args[++i];
    switch (flag) {
      case '--run':
        break;
      case '--reporter':
        opts.reporter = value();
        break;
      case '--outputFile':
        opts.outputFile = value();
        break;
      case '-c':
      case '--config':
        opts.config = value();
        break;
      case '--root':
        opts.root = resolve(value());
        break;
      case '-t':
      case '--testNamePattern':
        opts.namePattern = value();
        break;
      case '--shard':
        opts.shard = value();
        break;
      case '--last-failed':
        opts.lastFailed = true;
        break;
      case '--coverage':
        opts.coverage = true;
        break;
      case '--coverage-raw':
        opts.coverage = true;
        opts.coverageRaw = resolve(value());
        break;
      case '--maxWorkers':
        opts.maxWorkers = Number(value());
        break;
      case '--file-list':
        opts.fileList = resolve(value());
        break;
      case '--pool-child':
        opts.poolChild = true;
        break;
      default:
        if (a.startsWith('-')) throw new Error(`vc-test: unknown option ${a}`);
        if (opts.command === 'related') opts.related.push(a);
        else opts.filters.push(a);
    }
  }
  return opts;
}

/* -------------------------------------------------------------------------- */
/* Files                                                                      */
/* -------------------------------------------------------------------------- */

const DEFAULT_INCLUDE = ['**/*.{test,spec}.?(c|m)[jt]s?(x)'];
const DEFAULT_EXCLUDE = ['**/node_modules/**', '**/.git/**'];

async function findFiles(root, test, filters) {
  const include = test.include ?? DEFAULT_INCLUDE;
  const exclude = test.exclude ?? DEFAULT_EXCLUDE;
  const files = new Set();
  for (const pattern of include) {
    for await (const f of glob(pattern, { cwd: root, exclude: (p) => exclude.some((x) => matchesGlob(p, x)) })) files.add(resolve(root, f));
  }
  let list = [...files].filter((f) => !exclude.some((x) => matchesGlob(relative(root, f), x)));
  if (filters.length > 0) list = list.filter((f) => filters.some((filter) => f.includes(filter) || relative(root, f).includes(filter)));
  return list.sort();
}

function matchesGlob(path, pattern) {
  // `**/dist/**` names a directory's contents; the directory itself must match too.
  return pathMatchesGlob(path, pattern) || pathMatchesGlob(`${path}/x`, pattern);
}

/** The config file Vitest itself picks: `vitest.config.*` before `vite.config.*`. */
function defaultConfig(root) {
  for (const base of ['vitest.config', 'vite.config']) {
    for (const ext of ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']) {
      const file = resolve(root, `${base}.${ext}`);
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Selection: related, last-failed, shard                                     */
/* -------------------------------------------------------------------------- */

/**
 * The test files whose import graph reaches one of `changed` (absolute paths),
 * walked through the imports Vite's transform reports, static and dynamic.
 * Packages under node_modules are not walked: a changed file is the project's.
 * A changed setup file reaches every test, since every test imports it.
 */
async function relatedFiles(server, files, setupFiles, changed) {
  const env = server.environments.ssr;
  const targets = new Set(changed.map((f) => resolve(f)));
  const imports = new Map();
  const importsOf = async (id) => {
    if (imports.has(id)) return imports.get(id);
    const found = new Set();
    imports.set(id, found);
    let result;
    try {
      result = await env.transformRequest(id);
    } catch {
      return found;
    }
    for (const spec of [...(result?.deps ?? []), ...(result?.dynamicDeps ?? [])]) {
      const r = await env.pluginContainer.resolveId(spec, id);
      if (!r || r.external) continue;
      const dep = r.id.split('?')[0];
      if (dep.startsWith('\0') || dep.includes('/node_modules/')) continue;
      found.add(dep);
    }
    return found;
  };
  const reaches = async (start) => {
    const seen = new Set();
    const stack = [start];
    while (stack.length > 0) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      if (targets.has(id)) return true;
      for (const dep of await importsOf(id)) stack.push(dep);
    }
    return false;
  };
  for (const setup of setupFiles) if (await reaches(setup)) return files;
  const selected = [];
  for (const file of files) if (await reaches(file)) selected.push(file);
  return selected;
}

/** Where vc-test keeps the last run's failed files, for `--last-failed`. */
const lastRunFile = (root) => resolve(root, 'node_modules/.vc-test/last-run.json');

/** The files that failed in the last run, or undefined when there is no record of one. */
function lastFailedFiles(root) {
  const file = lastRunFile(root);
  if (!existsSync(file)) return undefined;
  return new Set(JSON.parse(readFileSync(file, 'utf8')).failedFiles.map((f) => resolve(root, f)));
}

/**
 * Shard M of N over the sorted file list: contiguous runs of whole files, the
 * first shards one file larger when N does not divide the count. It depends on
 * nothing but the list, so every machine computes the same split.
 */
function shardOf(files, spec) {
  const m = /^(\d+)\/(\d+)$/.exec(spec);
  const index = m ? Number(m[1]) : Number.NaN;
  const total = m ? Number(m[2]) : Number.NaN;
  if (!(total >= 1 && index >= 1 && index <= total)) throw new Error(`vc-test: --shard=${spec}: expected M/N with 1 <= M <= N`);
  const base = Math.floor(files.length / total);
  const extra = files.length % total;
  const from = (index - 1) * base + Math.min(index - 1, extra);
  return files.slice(from, from + base + (index <= extra ? 1 : 0));
}

function environmentOf(file, fallback) {
  const head = readFileSync(file, 'utf8').slice(0, 4000);
  const m = /@vitest-environment\s+([\w-]+)/.exec(head);
  return m ? m[1] : fallback;
}

const AsyncFunction = (async () => {}).constructor;
const KEYS = [ssrModuleExportsKey, ssrImportMetaKey, ssrImportKey, ssrDynamicImportKey, ssrExportAllKey, ssrExportNameKey, ssrRolldownRuntimeKey];
// V8 reports a new AsyncFunction's ranges from the start of the synthesized
// `async function anonymous(...) {`; the AST is the body, so the converter is
// given the header's length as the wrapper offset.
const WRAPPER_LENGTH = `async function anonymous(${[...KEYS, '__filename', '__dirname'].join(',')}\n) {\n`.length;

const isBare = (id) => typeof id === 'string' && !/^[./]|^\0|^[a-z]+:/i.test(id);
/** One real task, never a timer a test has faked: module loading is the runner's. */
const tick = () => new Promise((resolve) => globalThis[Symbol.for('vc-test.host')].real.setImmediate(resolve));

/* -------------------------------------------------------------------------- */
/* Hoisting                                                                   */
/* -------------------------------------------------------------------------- */

/*
 * `vi.mock` must run before the imports that read the mocked module, but ESM
 * evaluates every import before the module body. Vite's SSR transform turns the
 * imports into `await __vite_ssr_import__(...)` at the top of the module, so the
 * body-level `vi.mock` calls run too late. Move those calls (and the
 * `vi.hoisted` declarations they read) above the other import calls, keeping
 * the `vitest` import they read first. The statements aren't evaluated twice:
 * each moved statement is removed from where it was.
 */

/** A top-level import that Vite's SSR transform emitted. */
function ssrImport(node) {
  if (node.type !== 'VariableDeclaration' || node.declarations.length !== 1) return undefined;
  const init = node.declarations[0].init;
  if (init?.type !== 'AwaitExpression') return undefined;
  const call = init.argument;
  if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier' || call.callee.name !== '__vite_ssr_import__') return undefined;
  const spec = call.arguments[0]?.value;
  if (typeof spec !== 'string') return undefined;
  return { name: node.declarations[0].id.name, spec };
}

const RUNTIME_SPEC = /(^|\/)scripts\/vc-test\/runtime\.mjs$|(^|\/)runtime\.mjs$/;

/**
 * The method of a hoistable `vi.mock` / `vi.unmock` / `vi.hoisted` call, or
 * undefined. `imports` maps a local binding to its module specifier, so a call
 * through `vi` imported from `vitest` is told apart from one through a global.
 */
function hoistableCall(node, imports) {
  const call = node.type === 'ExpressionStatement' ? node.expression : node.type === 'VariableDeclaration' && node.declarations.length === 1 ? node.declarations[0].init : undefined;
  if (call?.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed) return undefined;
  const method = call.callee.property.name;
  if (method !== 'mock' && method !== 'unmock' && method !== 'hoisted') return undefined;
  const object = call.callee.object;
  let binding;
  if (object.type === 'Identifier') binding = object.name;
  else if (object.type === 'MemberExpression' && !object.computed && object.object.type === 'Identifier' && object.property.type === 'Identifier' && (object.property.name === 'vi' || object.property.name === 'vitest')) binding = object.object.name;
  else return undefined;
  const imported = imports.get(binding);
  if (imported !== undefined) return RUNTIME_SPEC.test(imported) ? method : undefined;
  return binding === 'vi' || binding === 'vitest' ? method : undefined;
}

function hoistStaticMocks(code, file) {
  if (!/(^|[^\w$])(vi|vitest)\.(mock|unmock|hoisted)\s*\(/.test(code)) return code;
  let ast;
  try {
    ast = parseAst(code);
  } catch {
    return code;
  }
  const imports = new Map();
  const importNodes = [];
  for (const node of ast.body) {
    const found = ssrImport(node);
    if (!found) continue;
    imports.set(found.name, found.spec);
    importNodes.push({ node, ...found });
  }
  const hoisted = [];
  for (const node of ast.body) {
    if (hoistableCall(node, imports)) hoisted.push(node);
  }
  if (hoisted.length === 0) return code;
  const bindings = new Set();
  const text = (node) => code.slice(node.start, node.end);
  for (const node of hoisted) {
    const source = text(node);
    for (const name of imports.keys()) if (new RegExp(`\\b${name}\\b`).test(source)) bindings.add(name);
  }
  const first = importNodes.filter((i) => bindings.has(i.name) || RUNTIME_SPEC.test(i.spec));
  const firstNodes = new Set(first.map((i) => i.node));
  const runtimeImports = first.map((i) => text(i.node));
  const otherImports = importNodes.filter((i) => !firstNodes.has(i.node)).map((i) => text(i.node));
  // The file's own name goes into the runtime before the factories register, so
  // a relative `vi.mock('./x')` resolves from the file that wrote it.
  const prelude = [`globalThis[Symbol.for("vc-test.host")].currentImporter = ${JSON.stringify(file)};`, ...runtimeImports, ...hoisted.map(text)];
  let rest = '';
  let at = 0;
  // Every import and every hoisted statement is written again above.
  const removed = [...importNodes.map((i) => i.node), ...hoisted].sort((a, b) => a.start - b.start);
  for (const node of removed) {
    rest += code.slice(at, node.start);
    // Keep the line count, so a stack trace still names the right line.
    rest += code.slice(node.start, node.end).replace(/[^\n]/g, '');
    at = node.end;
  }
  rest += code.slice(at);
  return `${prelude.join('\n')}\n${otherImports.join('\n')}\n${rest}`;
}

/* -------------------------------------------------------------------------- */
/* Module mocks                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The per-file registry `vi.mock` fills and the import hook reads. A mock is
 * matched by resolved module id, the way Vitest matches it, so `vi.mock('./x')`
 * in a test also covers `./x` reached from another directory and the bare
 * `vue` the library imports. Factories run once per registration and their
 * promise is shared by every import of that module.
 */
class MockRegistry {
  constructor(server, runner, freshKey) {
    this.server = server;
    this.runner = runner;
    this.freshKey = freshKey;
    this.entries = new Map();
  }

  async resolve(spec, importer) {
    try {
      const resolved = await this.server.environments.ssr.pluginContainer.resolveId(spec, importer);
      return resolved?.id;
    } catch {
      return undefined;
    }
  }

  register(spec, factory, importer) {
    if (typeof factory !== 'function') throw new Error(`vc-test: vi.mock("${spec}") needs a factory; automocking is not built (docs/vc-test.md, Scope)`);
    if (!importer) throw new Error('vc-test: vi.mock outside a module');
    const entry = { spec, factory, importer, resolved: undefined, exports: undefined };
    this.entries.set(`${importer}\0${spec}`, entry);
    return entry;
  }

  unmock(spec, importer) {
    for (const [key, entry] of this.entries) if (entry.spec === spec && (entry.importer === importer || isBare(spec))) this.entries.delete(key);
  }

  async entryId(entry) {
    if (entry.resolved === undefined) entry.resolved = (await this.resolve(entry.spec, entry.importer)) ?? null;
    return entry.resolved;
  }

  async lookup(dep, importer) {
    if (this.entries.size === 0) return undefined;
    for (const entry of this.entries.values()) {
      if (entry.spec === dep && (entry.importer === importer || isBare(dep))) return entry;
    }
    const depId = await this.resolve(dep, importer);
    if (depId === undefined) return undefined;
    for (const entry of this.entries.values()) {
      if ((await this.entryId(entry)) === depId) return entry;
    }
    return undefined;
  }

  exports(entry) {
    if (entry.exports === undefined) {
      const actual = () => this.importActual(entry.spec, entry.importer);
      const value = entry.factory(actual);
      entry.exports = Promise.resolve(value);
    }
    return entry.exports;
  }

  /** The real module, past every mock on it but not on its dependencies. */
  async importActual(spec, importer) {
    const resolved = await this.resolve(spec, importer);
    // A package is imported by the name that externalized it (Node's own
    // import, so the library sees the instance Node does), and a project file
    // by its path through the runner. A server-only alias still has a path.
    if (resolved !== undefined && !resolved.startsWith('node:') && !resolved.includes('/node_modules/')) return this.runner.import(resolved);
    if (isBare(spec)) {
      if (resolved === undefined || resolved.startsWith('node:')) return import(spec);
      // The same per-file URL the evaluator loads, so `importOriginal` and the
      // app's own import are one instance.
      const url = pathToFileURL(resolved);
      url.searchParams.set('vc-test', this.freshKey);
      return import(url.href).catch(() => import(spec));
    }
    if (resolved !== undefined) return this.runner.import(resolved);
    return this.runner.import(spec);
  }
}

/**
 * Vite's evaluator, with the differences a test module sees under Vitest:
 *
 * - `__filename` and `__dirname` are defined. They are parameters on the same
 *   header line, so the inherited line offset for stack traces still holds.
 * - The exports object is not sealed, so `vi.spyOn(module, 'name')` works.
 * - A dynamic `import('file:///...')` goes through the runner as a path.
 * - A module outside the root (a build a test wrote to a temporary directory)
 *   resolves a bare import from the project root, as if the root imported it.
 */
class Evaluator extends ESModulesEvaluator {
  constructor(root, resolveFromRoot, freshKey) {
    super();
    this.root = root;
    this.resolveFromRoot = resolveFromRoot;
    this.freshKey = freshKey;
  }

  /**
   * A package Node loads itself is cached for the whole process, but Vitest
   * gives each file a process of its own: a module-scope write (Vue's
   * `__VUE_HMR_RUNTIME__`, a one-shot global) happens again for that file. The
   * query makes the same fresh instance for a file without a new process.
   */
  async runExternalModule(filepath) {
    await tick();
    if (!filepath.startsWith('file:') || this.freshKey === undefined) return super.runExternalModule(filepath);
    const url = new URL(filepath);
    url.searchParams.set('vc-test', this.freshKey);
    return import(url.href).catch(() => super.runExternalModule(filepath));
  }

  async runInlinedModule(context, code, mod) {
    const file = mod.file ?? '';
    const outside = file !== '' && !file.startsWith(`${this.root}/`);
    // A package resolved from the root is loaded by Node itself, as an
    // external is; the runner would inline its CommonJS files.
    const fromRoot = async (id) => {
      const r = await this.resolveFromRoot(id);
      return r === undefined ? undefined : import(pathToFileURL(r).href);
    };
    const dynamicImport = context[ssrDynamicImportKey];
    const staticImport = context[ssrImportKey];
    const host = globalThis[Symbol.for('vc-test.host')];
    // A module the file mocked is answered from the registry before it is
    // fetched, whether the import is static or dynamic.
    const mocked = async (id) => {
      const entry = await host?.mocks?.lookup(id, file);
      // Wrapped, because a factory may resolve to undefined and that is still a mock.
      return entry === undefined ? undefined : { value: await host.mocks.exports(entry) };
    };
    const values = KEYS.map((k) => context[k]);
    values[KEYS.indexOf(ssrDynamicImportKey)] = async (id, options) => {
      // A dynamic import crosses a task in Vitest's worker; in this process it
      // can settle inside the importing module's own await. The tick keeps a
      // module's background import (the Vue probe) from landing before the
      // code that started it resumes, which is the order tests are written to.
      await tick();
      if (typeof id === 'string' && id.startsWith('file://')) return dynamicImport(fileURLToPath(id), options);
      const mock = typeof id === 'string' ? await mocked(id) : undefined;
      if (mock !== undefined) return mock.value;
      if (outside && isBare(id)) return (await fromRoot(id)) ?? dynamicImport(id, options);
      return dynamicImport(id, options);
    };
    values[KEYS.indexOf(ssrImportKey)] = async (id, metadata) => {
      const mock = await mocked(id);
      if (mock !== undefined) return mock.value;
      if (outside && isBare(id)) return (await fromRoot(id)) ?? staticImport(id, metadata);
      return staticImport(id, metadata);
    };
    // Vite injects a static `import.meta.env = {...}` at the top of every
    // module (SSR form: `__vite_ssr_import_meta__.env`), which would freeze
    // what `vi.stubEnv` changes. The CLI puts the live proxy on this symbol;
    // keep the static object only as a fallback.
    const live = hoistStaticMocks(code, file).replace(/(__vite_ssr_import_meta__|import\.meta)\.env = \{/g, '$1.env = globalThis[Symbol.for("vc-test.env")] || {');
    const body = `"use strict";\n${live}`;
    let sourceURL = '';
    if (COVERAGE.enabled && file !== '') {
      const url = pathToFileURL(file).href;
      COVERAGE.modules.set(url, { code: body, map: inlineMap(code) });
      // V8 keys precise coverage by script URL. Without this every inlined
      // module is a function in cli.mjs, and the whole suite is one script.
      sourceURL = `\n//# sourceURL=${url}`;
    }
    await new AsyncFunction(...KEYS, '__filename', '__dirname', body + sourceURL)(...values, file, file === '' ? '' : dirname(file));
  }
}

/* -------------------------------------------------------------------------- */
/* One file                                                                   */
/* -------------------------------------------------------------------------- */

function snapshotGlobals() {
  const saved = new Map();
  for (const key of Reflect.ownKeys(globalThis)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  return saved;
}

function restoreGlobals(saved) {
  for (const key of Reflect.ownKeys(globalThis)) {
    if (!saved.has(key)) {
      try {
        Reflect.deleteProperty(globalThis, key);
      } catch {}
    }
  }
  for (const [key, descriptor] of saved) {
    const now = Object.getOwnPropertyDescriptor(globalThis, key);
    if (now && now.configurable === false) continue;
    if (now?.value === descriptor.value && now?.get === descriptor.get) continue;
    try {
      Object.defineProperty(globalThis, key, descriptor);
    } catch {}
  }
}

function envProxy() {
  const base = { BASE_URL: '/', MODE: 'test', DEV: true, PROD: false, SSR: false };
  const flags = new Set(['DEV', 'PROD', 'SSR']);
  return new Proxy(base, {
    get(target, key) {
      if (typeof key !== 'string') return target[key];
      if (Object.hasOwn(process.env, key)) return flags.has(key) ? process.env[key] === '1' || process.env[key] === 'true' : process.env[key];
      return target[key];
    },
    set(_target, key, value) {
      process.env[key] = flags.has(key) ? (value ? '1' : '') : String(value);
      return true;
    },
    has: (target, key) => key in target || Object.hasOwn(process.env, key),
    ownKeys: (target) => [...new Set([...Reflect.ownKeys(target), ...Object.keys(process.env)])],
    getOwnPropertyDescriptor: (target, key) => ({ value: target[key] ?? process.env[key], enumerable: true, configurable: true }),
  });
}

/* -------------------------------------------------------------------------- */
/* Coverage                                                                   */
/* -------------------------------------------------------------------------- */

const post = (session, method, params = {}) =>
  new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));

async function startCoverage() {
  COVERAGE.enabled = true;
  COVERAGE.session = new Session();
  COVERAGE.session.connect();
  await post(COVERAGE.session, 'Profiler.enable');
  await post(COVERAGE.session, 'Profiler.startPreciseCoverage', { callCount: true, detailed: true });
}

/**
 * Turn the V8 precise ranges into istanbul coverage, through the source map of
 * the code that ran (docs/vc-test.md). `ast-v8-to-istanbul` is the converter
 * Vitest's own v8 provider uses, so the report and the gate read the same shape.
 */
async function collectCoverage(config, root) {
  const { result } = await post(COVERAGE.session, 'Profiler.takePreciseCoverage');
  await post(COVERAGE.session, 'Profiler.stopPreciseCoverage');
  await post(COVERAGE.session, 'Profiler.disable');
  COVERAGE.session.disconnect();
  COVERAGE.session = undefined;

  const include = config.include ?? [];
  const exclude = config.exclude ?? [];
  const wanted = (file) => {
    const rel = relative(root, file);
    if (include.length > 0 && !include.some((pattern) => matchesGlob(rel, pattern))) return false;
    return !exclude.some((pattern) => matchesGlob(rel, pattern));
  };
  const coverage = createCoverageMap({});
  for (const script of result) {
    const module = COVERAGE.modules.get(script.url);
    if (module === undefined) continue;
    let file;
    try {
      file = fileURLToPath(script.url);
    } catch {
      continue;
    }
    if (!wanted(file)) continue;
    let ast;
    try {
      ast = await parseAstAsync(module.code);
    } catch {
      continue;
    }
    const converted = await v8ToIstanbul({ code: module.code, sourceMap: module.map, ast, coverage: script, wrapperLength: WRAPPER_LENGTH });
    // An `if` with no `else` has no source path for the converter's synthetic
    // else. At a single-line nested `if` its count can come out negative or 0
    // even though the condition was evaluated both ways, which is a range
    // boundary, not a missed branch. Count the synthetic path as taken when the
    // `if` itself ran; a never-evaluated `if` keeps its zero.
    for (const data of Object.values(converted)) {
      for (const [id, branch] of Object.entries(data.branchMap)) {
        const synthetic = branch.locations.map((location, index) => (location?.start?.line == null ? index : -1)).filter((index) => index >= 0);
        if (branch.type !== 'if' || synthetic.length === 0) continue;
        const executed = data.b[id].some((count, index) => !synthetic.includes(index) && count > 0);
        if (executed) for (const index of synthetic) data.b[id][index] = Math.max(1, data.b[id][index]);
      }
    }
    coverage.merge(converted);
  }
  return coverage;
}

async function writeCoverage(coverage, config, root) {
  const dir = resolve(root, config.reportsDirectory ?? 'coverage');
  const context = libReport.createContext({ dir, coverageMap: coverage, watermarks: config.watermarks });
  for (const entry of config.reporter ?? ['text']) {
    const [name, options] = Array.isArray(entry) ? entry : [entry, {}];
    const reporter = await libReport.createAsync(name, { skipFull: config.skipFull, projectRoot: root, ...options });
    reporter.execute(context);
  }

  const summary = coverage.getCoverageSummary();
  let failed = false;
  for (const axis of ['lines', 'functions', 'branches', 'statements']) {
    const floor = config.thresholds?.[axis];
    if (typeof floor === 'number' && summary[axis].pct < floor) {
      failed = true;
      process.stderr.write(`vc-test: coverage ${axis} ${summary[axis].pct}% is below the ${floor}% threshold\n`);
    }
  }
  return failed;
}

/** This process's coverage; a pool child stops at the raw map for its parent. */
async function reportCoverage(config, root, rawDir) {
  const coverage = await collectCoverage(config, root);
  if (rawDir !== undefined) {
    await mkdir(rawDir, { recursive: true });
    await writeFile(join(rawDir, 'coverage-final.json'), JSON.stringify(coverage.toJSON()));
    return false;
  }
  return writeCoverage(coverage, config, root);
}

/** Combine the JSON reports of pool children, in file order. */
function mergeReports(reports, startTime, selected) {
  const testResults = reports.flatMap((report) => report.testResults).sort((a, b) => a.name.localeCompare(b.name));
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let todo = 0;
  let failedFiles = 0;
  for (const file of testResults) {
    for (const test of file.assertionResults) {
      if (test.status === 'passed') passed++;
      else if (test.status === 'failed') failed++;
      else if (test.status === 'todo') todo++;
      else pending++;
    }
    if (file.status === 'failed') failedFiles++;
  }
  return {
    numTotalTestSuites: testResults.length,
    numPassedTestSuites: testResults.length - failedFiles,
    numFailedTestSuites: failedFiles,
    numPendingTestSuites: 0,
    numTotalTests: passed + failed + pending + todo,
    numPassedTests: passed,
    numFailedTests: failed,
    numPendingTests: pending,
    numTodoTests: todo,
    startTime,
    success: failed === 0 && failedFiles === 0 && (testResults.length > 0 || selected),
    testResults,
  };
}

/** One child process per chunk of files; each writes the same JSON a run does. */
async function runPool(files, opts, test, coverageEnabled, coverageConfig, selected) {
  const count = Math.max(1, Math.min(opts.workers, files.length));
  const dir = await mkdtemp(join(tmpdir(), 'vc-test-pool-'));
  try {
    // One environment per child: Vue's runtime-dom reads `document` when it
    // loads, and a child that loaded it under `node` cannot then hand a DOM to
    // a happy-dom file. Vitest gives each file a process; a child gives each
    // environment one, which is the part of it a shared module cache needs.
    const groups = new Map();
    for (const file of files) {
      const env = environmentOf(file, test.environment ?? 'node');
      if (!groups.has(env)) groups.set(env, []);
      groups.get(env).push(file);
    }
    const envs = [...groups.keys()];
    const perEnv = new Map(envs.map((env) => [env, 1]));
    for (let left = count - envs.length, index = 0; left > 0; left--, index++) perEnv.set(envs[index % envs.length], perEnv.get(envs[index % envs.length]) + 1);
    const lists = [];
    for (const env of envs) {
      const group = groups.get(env);
      const n = Math.min(perEnv.get(env), group.length);
      const chunks = Array.from({ length: n }, () => []);
      group.forEach((file, index) => {
        chunks[index % n].push(file);
      });
      lists.push(...chunks);
    }
    const children = lists.map((list, index) => {
      const listFile = join(dir, `files-${index}.json`);
      writeFileSync(listFile, JSON.stringify(list));
      const args = [fileURLToPath(import.meta.url), 'run', '--file-list', listFile, '--reporter=json', '--outputFile', join(dir, `report-${index}.json`), '--pool-child'];
      if (opts.config !== undefined) args.push('-c', opts.config);
      if (opts.namePattern !== undefined) args.push('-t', opts.namePattern);
      if (coverageEnabled) args.push('--coverage-raw', join(dir, `coverage-${index}`));
      return spawn(process.execPath, args, { cwd: opts.root, env: process.env, stdio: ['ignore', 'inherit', 'inherit'] });
    });
    await Promise.all(
      children.map(
        (child) =>
          new Promise((resolve, reject) => {
            child.on('error', reject);
            child.on('close', resolve);
          }),
      ),
    );
    const reports = [];
    for (let index = 0; index < lists.length; index++) {
      try {
        reports.push(JSON.parse(readFileSync(join(dir, `report-${index}.json`), 'utf8')));
      } catch (error) {
        throw new Error(`vc-test: pool child ${index + 1} wrote no report: ${error.message}`);
      }
    }
    const report = mergeReports(reports, Date.now(), selected);
    let coverageFailed = false;
    if (coverageEnabled) {
      const coverage = createCoverageMap({});
      for (let index = 0; index < lists.length; index++) {
        const file = join(dir, `coverage-${index}`, 'coverage-final.json');
        if (existsSync(file)) coverage.merge(JSON.parse(readFileSync(file, 'utf8')));
      }
      coverageFailed = await writeCoverage(coverage, coverageConfig, opts.root);
    }
    return { report, coverageFailed };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runFile(server, file, ctx) {
  const host = ctx.host;
  const saved = snapshotGlobals();
  const environment = environmentOf(file, ctx.test.environment ?? 'node');
  const fileResult = { file, results: [], fileErrors: [], unhandled: [] };
  host.unhandled = fileResult.unhandled;
  if (environment !== 'node' && environment !== 'happy-dom') {
    fileResult.fileErrors.push(new Error(`vc-test: environment "${environment}" is not built yet (docs/vc-test.md, Scope)`));
    return fileResult;
  }
  const freshKey = Buffer.from(file).toString('base64url');
  const runner = createServerModuleRunner(server.environments.ssr, {
    hmr: false,
    evaluator: new Evaluator(server.config.root, async (id) => (await server.environments.ssr.pluginContainer.resolveId(id, resolve(server.config.root, 'index.html')))?.id, freshKey),
    createImportMeta: async (path) => ({ ...(await createDefaultImportMeta(path)), env: envProxy() }),
  });
  // A named import that an external package does not export reads as
  // undefined, as under Vitest, instead of failing the whole file at link time.
  runner.processImport = (exports) => exports;
  host.resetModules = () => {
    for (const node of [...runner.evaluatedModules.idToModuleMap.values()]) {
      if (!OWN.has(node.file ?? node.id)) runner.evaluatedModules.invalidateModule(node);
    }
  };
  // This file's mocks. The runtime asks for the registrations and the actual
  // module, and the evaluator answers an import from here before fetching it.
  const mocks = new MockRegistry(server, runner, freshKey);
  host.mocks = mocks;
  host.currentImporter = file;
  host.importActual = (spec) => mocks.importActual(spec, host.currentImporter);
  // The file's own console. Node writes its process warnings to the console it
  // started with, so a test's spy on console.error sees the test's calls only.
  const sink = new Console({ stdout: process.stdout, stderr: process.stderr });
  globalThis.console = sink;
  let dom;
  try {
    if (environment === 'happy-dom') dom = await createDom(ctx.test.environmentOptions?.happyDOM);
    const runtime = await runner.import(RUNTIME);
    // The config's console policy, applied from here on: this module's own
    // import is the last one the plain console sees.
    runtime._installConsole(sink, { onConsoleLog: ctx.test.onConsoleLog, silent: ctx.test.silent });
    if (ctx.test.globals) {
      for (const name of ['describe', 'it', 'test', 'suite', 'expect', 'vi', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach', 'expectTypeOf', 'assertType', 'chai']) {
        Object.defineProperty(globalThis, name, { value: runtime[name], writable: true, configurable: true, enumerable: false });
      }
    }
    for (const setup of ctx.setupFiles) await runner.import(setup);
    await runner.import(file);
    // The file's tests come after every module load; a `vi.doMock` in a test
    // resolves its relative path from this file, not from the last prelude.
    host.currentImporter = file;
    const { results, fileErrors } = await host.runFile(file);
    fileResult.results = results;
    fileResult.fileErrors.push(...fileErrors);
  } catch (e) {
    fileResult.fileErrors.push(e);
  } finally {
    try {
      host.teardownFile?.();
    } catch (e) {
      fileResult.fileErrors.push(e);
    }
    // Let a rejection the file left behind surface while it is still this file's.
    await new Promise((r) => host.real.setTimeout(r, 0));
    host.runFile = undefined;
    host.teardownFile = undefined;
    host.mocks = undefined;
    host.currentImporter = undefined;
    host.importActual = undefined;
    await runner.close();
    try {
      await dom?.close();
    } catch (e) {
      fileResult.fileErrors.push(e);
    }
    restoreGlobals(saved);
  }
  return fileResult;
}

/* -------------------------------------------------------------------------- */
/* Report                                                                     */
/* -------------------------------------------------------------------------- */

function toJson(fileResults, startTime, selected) {
  const testResults = [];
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let todo = 0;
  let failedFiles = 0;
  for (const r of fileResults) {
    const assertionResults = r.results.map((t) => ({ ...t, meta: {}, tags: [] }));
    // An unhandled error is a failed entry of the file it happened in, so a
    // reader of this file alone sees it (Vitest drops it here: docs/vc-test.md).
    for (const u of r.unhandled) {
      assertionResults.push({
        ancestorTitles: [],
        fullName: `vc-test: unhandled ${u.kind}${u.test ? ` during "${u.test}"` : ''}`,
        title: `vc-test: unhandled ${u.kind}`,
        status: 'failed',
        duration: 0,
        failureMessages: [u.error?.stack ?? String(u.error)],
        meta: {},
        tags: [],
      });
    }
    for (const t of assertionResults) {
      if (t.status === 'passed') passed++;
      else if (t.status === 'failed') failed++;
      else if (t.status === 'todo') todo++;
      else pending++;
    }
    const fileFailed = r.fileErrors.length > 0 || assertionResults.some((t) => t.status === 'failed');
    if (fileFailed) failedFiles++;
    testResults.push({
      assertionResults,
      startTime,
      endTime: Date.now(),
      status: fileFailed ? 'failed' : 'passed',
      message: r.fileErrors[0] ? (r.fileErrors[0].stack ?? r.fileErrors[0].message ?? String(r.fileErrors[0])) : '',
      name: r.file,
    });
  }
  return {
    numTotalTestSuites: fileResults.length,
    numPassedTestSuites: fileResults.length - failedFiles,
    numFailedTestSuites: failedFiles,
    numPendingTestSuites: 0,
    numTotalTests: passed + failed + pending + todo,
    numPassedTests: passed,
    numFailedTests: failed,
    numPendingTests: pending,
    numTodoTests: todo,
    startTime,
    // No files is a failure, unless a selection (related, last-failed) chose none.
    success: failed === 0 && failedFiles === 0 && (fileResults.length > 0 || selected),
    testResults,
  };
}

function printDefault(report, root) {
  const lines = [];
  for (const f of report.testResults) {
    const mark = f.status === 'passed' ? 'ok  ' : 'FAIL';
    lines.push(`${mark} ${relative(root, f.name)} (${f.assertionResults.length} tests)`);
    if (f.message) lines.push(`     ${f.message.split('\n').join('\n     ')}`);
    for (const t of f.assertionResults) {
      if (t.status !== 'failed') continue;
      lines.push(`     x ${t.fullName}`);
      for (const m of t.failureMessages) lines.push(`       ${m.split('\n').slice(0, 12).join('\n       ')}`);
    }
  }
  lines.push('');
  lines.push(`Tests: ${report.numPassedTests} passed, ${report.numFailedTests} failed, ${report.numPendingTests} skipped, ${report.numTodoTests} todo, ${report.numTotalTests} total`);
  lines.push(`Files: ${report.numPassedTestSuites} passed, ${report.numFailedTestSuites} failed, ${report.numTotalTestSuites} total`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.command === 'related' && opts.related.length === 0) throw new Error('vc-test: related needs at least one changed file');
  process.env.NODE_ENV ??= 'test';
  const ENV = envProxy();
  globalThis[Symbol.for('vc-test.env')] = ENV;

  const real = {
    setTimeout: globalThis.setTimeout,
    setImmediate: globalThis.setImmediate,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    Date: globalThis.Date,
    now: performance.now.bind(performance),
  };
  const host = { real, provided: {}, relative: (f) => relative(opts.root, f) };
  globalThis[Symbol.for('vc-test.host')] = host;

  const server = await createServer({
    root: opts.root,
    configFile: opts.config ? resolve(opts.root, opts.config) : defaultConfig(opts.root),
    mode: 'test',
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    plugins: [
      {
        name: 'vc-test',
        enforce: 'pre',
        config: () => ({ resolve: { alias: [{ find: /^vitest$/, replacement: RUNTIME }] } }),
      },
    ],
  });

  const test = server.config.test ?? {};
  const coverageConfig = test.coverage ?? {};
  const coverageEnabled = opts.coverage || coverageConfig.enabled === true;
  host.testTimeout = test.testTimeout ?? 5000;
  host.hookTimeout = test.hookTimeout ?? 10000;
  host.namePattern = opts.namePattern ? new RegExp(opts.namePattern) : undefined;
  // Both suites set clearMocks: false and no mockReset. A config that turns either on fails here, by name.
  for (const key of ['clearMocks', 'mockReset']) {
    if (test[key]) throw new Error(`vc-test: test.${key}: true is not built (docs/vc-test.md, Scope)`);
  }
  host.beforeEachTry = () => {
    const vi = host.vi;
    if (test.restoreMocks) vi.restoreAllMocks();
    if (test.unstubEnvs) vi.unstubAllEnvs();
    if (test.unstubGlobals) vi.unstubAllGlobals();
  };

  // A config's Vite plugins may provide values to the tests through Vitest's
  // `configureVitest` hook (src/vite-hmr.ts does: `sharedBus.exclude`). vc-test
  // hands that hook the part of the context such a plugin reads.
  // An injected project (the plugin's island project) is not built: its files
  // fail by name rather than run in the wrong environment.
  const project = { name: test.name ?? '', provide: (k, v) => (host.provided[k] = v), config: { root: server.config.root, exclude: [...(test.exclude ?? DEFAULT_EXCLUDE)] } };
  const injected = [];
  for (const plugin of server.config.plugins) {
    if (typeof plugin.configureVitest !== 'function') continue;
    await plugin.configureVitest({
      vitest: { version: '5.1.2', config: { reporters: [], coverage: { enabled: coverageEnabled } }, logger: { error: (m) => process.stderr.write(`${m}\n`), warn: (m) => process.stderr.write(`${m}\n`), log: (m) => process.stdout.write(`${m}\n`) } },
      project,
      injectTestProjects: async (...configs) => {
        injected.push(...configs.flat());
        return [];
      },
    });
  }
  test.exclude = project.config.exclude;

  const setupFiles = [].concat(test.setupFiles ?? []).map((f) => resolve(server.config.root, f));
  const onVitest = new Set(JSON.parse(readFileSync(resolve(HERE, 'on-vitest.json'), 'utf8')).files.map((f) => resolve(server.config.root, f)));
  const found = await findFiles(server.config.root, test, opts.filters);
  let files = found.filter((f) => !onVitest.has(f));
  const leftToVitest = found.length - files.length;
  if (leftToVitest > 0) process.stderr.write(`vc-test: ${leftToVitest} file(s) left to Vitest (scripts/vc-test/on-vitest.json)\n`);

  // Selection narrows in this order: related, then last-failed, then shard.
  // A selection that comes out empty is a successful run of nothing, as
  // Vitest's `related` is when no test reaches the change.
  let selected = false;
  if (opts.command === 'related') {
    files = await relatedFiles(server, files, setupFiles, opts.related);
    selected = true;
    process.stderr.write(`vc-test: related: ${files.length} file(s) reach the ${opts.related.length} changed file(s)\n`);
  }
  if (opts.lastFailed) {
    const failed = lastFailedFiles(server.config.root);
    if (failed === undefined) process.stderr.write('vc-test: --last-failed: no record of a last run, running every file\n');
    else {
      files = files.filter((f) => failed.has(f));
      selected = true;
      process.stderr.write(`vc-test: --last-failed: ${files.length} file(s) failed last run\n`);
    }
  }
  if (opts.shard !== undefined) files = shardOf(files, opts.shard);
  if (opts.fileList !== undefined) {
    files = JSON.parse(readFileSync(opts.fileList, 'utf8')).map((file) => resolve(file));
    selected = true;
  }
  const notBuilt = [];
  for (const p of injected) {
    for (const f of await findFiles(server.config.root, { include: p.test?.include ?? [], exclude: DEFAULT_EXCLUDE }, opts.filters)) notBuilt.push({ file: f, name: p.test?.name ?? 'injected' });
  }

  // Global setup: each file's default export gets a project to `provide` on.
  const teardowns = [];
  if (test.globalSetup) {
    const runner = createServerModuleRunner(server.environments.ssr, { hmr: false });
    const project = { provide: (k, v) => (host.provided[k] = v), config: { root: server.config.root }, vitest: { config: { coverage: { enabled: coverageEnabled } } } };
    for (const f of [].concat(test.globalSetup)) {
      const mod = await runner.import(resolve(server.config.root, f));
      const r = await (mod.default ?? mod.setup)?.(project);
      if (typeof r === 'function') teardowns.push(r);
      if (typeof mod.teardown === 'function') teardowns.push(mod.teardown);
    }
    await runner.close();
  }

  const onRejection = (error) => host.unhandled?.push({ kind: 'rejection', test: host.currentTest, error });
  const onException = (error) => host.unhandled?.push({ kind: 'error', test: host.currentTest, error });
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);

  const configured = opts.maxWorkers ?? (Number.isFinite(test.maxWorkers) ? test.maxWorkers : undefined) ?? (process.env.VC_MAX_WORKERS ? Number(process.env.VC_MAX_WORKERS) : undefined);
  opts.workers = test.fileParallelism === false || opts.poolChild ? 1 : Math.max(1, Math.min(configured ?? Math.min(4, availableParallelism()), files.length || 1));
  const pooled = !opts.poolChild && opts.workers > 1 && files.length > 1 && notBuilt.length === 0;

  const startTime = Date.now();
  let report;
  let coverageFailed = false;
  if (pooled) {
    ({ report, coverageFailed } = await runPool(files, opts, test, coverageEnabled, coverageConfig, selected));
    for (const t of teardowns.reverse()) await t();
  } else {
    if (coverageEnabled) await startCoverage();
    const fileResults = [];
    for (const file of files) fileResults.push(await runFile(server, file, { host, test, setupFiles }));
    for (const { file, name } of notBuilt) fileResults.push({ file, results: [], unhandled: [], fileErrors: [new Error(`vc-test: the injected project "${name}" is not built yet (docs/vc-test.md, Scope)`)] });
    for (const t of teardowns.reverse()) await t();
    coverageFailed = coverageEnabled ? await reportCoverage(coverageConfig, server.config.root, opts.coverageRaw) : false;
    report = toJson(fileResults, startTime, selected);
  }
  await server.close();

  if (!opts.poolChild) {
    await mkdir(dirname(lastRunFile(server.config.root)), { recursive: true });
    await writeFile(
      lastRunFile(server.config.root),
      JSON.stringify({ failedFiles: report.testResults.filter((f) => f.status === 'failed').map((f) => relative(server.config.root, f.name)) }),
    );
  }
  if (opts.reporter === 'json') {
    const text = JSON.stringify(report);
    if (opts.outputFile) {
      await writeFile(resolve(opts.root, opts.outputFile), text);
      if (!opts.poolChild) printDefault(report, opts.root);
    } else if (!opts.poolChild) process.stdout.write(text);
  } else if (!opts.poolChild) printDefault(report, opts.root);
  process.exitCode = report.success && !coverageFailed ? 0 : 1;
}

main().catch((e) => {
  process.stderr.write(`${e?.stack ?? e}\n`);
  process.exitCode = 1;
});
