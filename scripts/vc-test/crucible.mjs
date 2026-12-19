// vc-test as a Crucible worker: `cli.mjs --crucible-worker <rules.json> <root> <filter>`.
//
// Crucible (the same author's test tool, its `crates/js/PROTOCOL.md`) starts
// warm workers, sends each one test file a line on stdin, and reads Crucible's
// event stream back on stdout. This module is that worker loop over vc-test's
// own runFile: same Vite server, same runtime, same isolation as `run`; only
// the files come from stdin and the results go out as events, a test at a
// time, so Crucible's live map advances while a file runs.
//
// stdout carries nothing but protocol lines (written with writeSync on fd 1);
// a test's own prints go into its `test:output`, a file's other prints into
// its `done` line's stderr. Under Crucible's `--coverage` (CRUCIBLE_JS_COVERAGE
// set), V8's precise coverage is taken through this process's inspector at
// each test's start and end, raw per file, as the protocol names it.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

/** Crucible's `--filter`: a delimited pattern is a regular expression; anything else a case-insensitive part of a test's id, `*` any run. */
export function filterOf(text) {
  if (text === '' || text === undefined) return null;
  const delimited = /^([^\w\s\\])(.*)\1([a-z]*)$/s.exec(text);
  if (delimited) {
    try {
      return new RegExp(delimited[2], delimited[3].replace(/[^dgimsuvy]/g, ''));
    } catch {}
  }
  return new RegExp(
    text
      .split('*')
      .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*'),
    'i',
  );
}

/** The event stream, in the envelope the rules name. */
class Events {
  #seq = 0;
  #rules;

  constructor(rules) {
    this.#rules = rules.events;
  }

  emit(event, payload = {}) {
    if (!this.#rules.names.includes(event)) throw new Error(`vc-test: \`${event}\` is no event Crucible's rules name`);
    this.#seq++;
    const ts = new Date().toISOString().replace('Z', '000+00:00');
    writeSync(1, `${JSON.stringify({ ver: this.#rules.version, event, ts, seq: this.#seq, ...payload })}\n`);
  }
}

/** V8's precise coverage, a take per test (PROTOCOL.md, `CRUCIBLE_JS_COVERAGE`). */
async function coverageTaker(root, dir) {
  const prefix = root.endsWith(sep) ? root : root + sep;
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Debugger.enable');
  await session.post('Profiler.startPreciseCoverage', {
    callCount: true,
    detailed: true,
  });
  const projectPath = (url) => {
    let path = url.replace(/\?.*$/, '');
    if (path.startsWith('file:')) {
      try {
        path = fileURLToPath(path);
      } catch {
        return null;
      }
    }
    if (!path.startsWith(prefix) || path.includes(`${sep}node_modules${sep}`)) return null;
    return path.slice(prefix.length).split(sep).join('/');
  };
  let scripts = {};
  let tests = {};
  const sources = new Map();
  const written = new Set();
  mkdirSync(join(dir, 'sources'), { recursive: true });
  return {
    async take(bucket) {
      const { result } = await session.post('Profiler.takePreciseCoverage');
      if (bucket === undefined) return;
      const into = (tests[bucket] ??= []);
      for (const script of result) {
        const path = projectPath(script.url);
        if (path === null) continue;
        const ranges = [];
        let ran = false;
        for (const fn of script.functions) {
          for (const r of fn.ranges) {
            ranges.push(r.startOffset, r.endOffset, r.count);
            ran ||= r.count > 0;
          }
        }
        if (!ran) continue;
        if (!(script.scriptId in scripts)) {
          if (!sources.has(script.scriptId)) {
            const { scriptSource } = await session.post('Debugger.getScriptSource', { scriptId: script.scriptId });
            // Written once a worker, by its hash: the modules each file evaluates anew are the same text.
            const hash = createHash('sha256').update(scriptSource).digest('hex');
            if (!written.has(hash)) {
              writeFileSync(join(dir, 'sources', hash), scriptSource);
              written.add(hash);
            }
            sources.set(script.scriptId, hash);
          }
          scripts[script.scriptId] = {
            path,
            source: sources.get(script.scriptId),
          };
        }
        into.push({ script: script.scriptId, ranges });
      }
    },
    write(file) {
      const shared = tests[''] ?? [];
      delete tests[''];
      for (const id of Object.keys(tests)) tests[id].push(...shared);
      writeFileSync(join(dir, `${file.replaceAll('/', '__')}.v8.json`), JSON.stringify({ scripts, tests }));
      scripts = {};
      tests = {};
    },
  };
}

const OUTCOME = {
  passed: 'pass',
  skipped: 'skip',
  pending: 'skip',
  todo: 'incomplete',
};
const firstLine = (text) => String(text).split('\n')[0];

/**
 * The worker loop. `runFile(absolutePath)` is vc-test's, returning its file
 * result; `host` is vc-test's host, whose test hooks this sets.
 */
export async function crucibleWorker({ rulesFile, root, filterText, host, runFile, coverage, environmentOf }) {
  /** This process's environment, its first file's; a worker each for the others. */
  let home = null;
  const delegates = new Map();
  const events = new Events(JSON.parse(readFileSync(rulesFile, 'utf8')));
  const filter = filterOf(filterText);
  const cov = process.env.CRUCIBLE_JS_COVERAGE ? await coverageTaker(root, process.env.CRUCIBLE_JS_COVERAGE) : null;
  // vc-test names each module's script by its file URL only while coverage is on.
  if (cov !== null) coverage.enabled = true;

  // Every print goes to whoever is listening now: the running test, or the file.
  let testOut = null;
  let fileOut = [];
  const capture = (chunk, encoding, cb) => {
    const text =
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8');
    (testOut ?? fileOut).push(text);
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') done();
    return true;
  };
  const real = { out: process.stdout.write, err: process.stderr.write };
  process.stdout.write = capture;
  process.stderr.write = capture;
  try {
    await serve();
  } finally {
    // Whatever ends the loop says so where a person reads it.
    process.stdout.write = real.out;
    process.stderr.write = real.err;
  }

  async function serve() {
    let file = '';
    let emitted = new Set();
    let counts = {};
    let leftOut = 0;
    const idOf = (record) => `${file}::${[...record.ancestorTitles, record.title].join(' > ')}`;
    const finish = (record, errors = [], assertions = 0) => {
      const id = idOf(record);
      const output = testOut?.join('') ?? '';
      testOut = null;
      if (output !== '') events.emit('test:output', { id, output });
      let outcome = OUTCOME[record.status];
      let message = null;
      if (record.status === 'failed') {
        // Crucible's split: an assertion that did not hold fails; anything else thrown errors.
        outcome = errors.length > 0 && errors.every((e) => e?.name === 'AssertionError') ? 'fail' : 'error';
        message = record.failureMessages.join('\n\n');
      } else if (record.status === 'todo') message = 'todo';
      else if (record.status === 'passed' && assertions === 0) [outcome, message] = ['risky', 'no expectation ran'];
      const payload = {
        id,
        outcome,
        duration: record.duration / 1000,
        assertions,
      };
      if (message !== null && message !== '') payload.message = message;
      events.emit('test:finish', payload);
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      emitted.add(record);
    };

    host.accepts = (ancestors, name) => {
      if (filter === null || filter.test(`${file}::${[...ancestors, name].join(' > ')}`)) return true;
      leftOut++;
      return false;
    };
    host.onTestStart = async (record) => {
      await cov?.take('');
      events.emit('test:start', { id: idOf(record) });
      testOut = [];
    };
    host.onTestEnd = async (record, errors, assertions) => {
      await cov?.take(idOf(record));
      finish(record, errors, assertions);
    };

    // stdin is the protocol's: the next file comes on it. A test that drives
    // process.stdin (tests/mcp.test.ts emits 'data' on it, src/mcp.ts pauses
    // it) would take that line, and the worker would wait for ever. So the
    // worker keeps the real one, and each file gets a stand-in of its own.
    const input = process.stdin;
    let standIn = new PassThrough();
    Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, get: () => standIn });
    writeSync(1, `${JSON.stringify({ worker: 'ready', via: 'vc-test' })}\n`);
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      file = line.trim();
      if (file === '') continue;
      // One environment a process (vc-test's pool rule, cli.mjs runPool): this
      // worker keeps the first file's; a file of another goes to a worker of its own.
      let environment = home;
      try {
        environment = environmentOf(join(root, file));
      } catch {}
      home ??= environment;
      if (environment !== home) {
        await delegate(environment).run(file);
        continue;
      }
      standIn = new PassThrough();
      emitted = new Set();
      counts = {};
      leftOut = 0;
      fileOut = [];
      await cov?.take();
      events.emit('suite:start', { file });
      let result;
      try {
        result = await runFile(join(root, file));
      } catch (e) {
        // vc-test's runFile reads the file before its own try (its environment line).
        result = { results: [], unhandled: [], fileErrors: [e] };
      }
      // A test never started (skipped, todo, under a beforeAll that failed) has its record only.
      for (const record of result.results) {
        if (emitted.has(record)) continue;
        events.emit('test:start', { id: idOf(record) });
        finish(record);
      }
      // An error nobody handled is the file's test that failed, as vc-test's JSON report has it.
      for (const u of result.unhandled) {
        const id = `${file}::vc-test: unhandled ${u.kind}${u.test ? ` during "${u.test}"` : ''}`;
        events.emit('test:start', { id });
        events.emit('test:finish', {
          id,
          outcome: 'error',
          duration: 0,
          assertions: 0,
          message: u.error?.stack ?? String(u.error),
        });
        counts.error = (counts.error ?? 0) + 1;
      }
      await cov?.take('');
      cov?.write(file);
      events.emit('suite:finish', { file, counts, left_out: leftOut });
      // A file that did not load, or whose hooks around its tests threw, is broken (code 2).
      const broken = result.fileErrors.map(
        (e) => `vc-test: ${relative(root, join(root, file))}: ${e?.stack ?? firstLine(e)}\n`,
      );
      writeSync(
        1,
        `${JSON.stringify({ worker: 'done', file, code: broken.length > 0 ? 2 : 0, stderr: fileOut.join('') + broken.join('') })}\n`,
      );
    }
    await Promise.all([...delegates.values()].map((d) => d.close()));
  }

  /**
   * The worker for files of `environment`: this script again, as a Crucible
   * worker, its lines passed through as they come (its ready line kept back:
   * Crucible saw this worker's). Crucible numbers the run's stream itself, so
   * its `seq` need not follow this one's.
   */
  function delegate(environment) {
    let worker = delegates.get(environment);
    if (worker !== undefined) return worker;
    const child = spawn(process.execPath, [process.argv[1], '--crucible-worker', rulesFile, root, filterText ?? ''], {
      cwd: root,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const waiting = [];
    let said = '';
    child.stderr.on('data', (chunk) => {
      said += chunk;
    });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (text) => {
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {}
      if (parsed?.worker === 'ready') return;
      writeSync(1, `${text}\n`);
      if (parsed?.worker === 'done') waiting.shift()?.resolve();
    });
    const ended = new Promise((resolve) => {
      child.on('close', (code) => {
        // A file it was running when it ended is broken, as Crucible reports a worker that dies.
        for (const { file: lost, resolve: next } of waiting.splice(0)) {
          const stderr = `vc-test: the ${environment} worker ended (exit ${code}) while it ran this file\n${said}`;
          writeSync(1, `${JSON.stringify({ worker: 'done', file: lost, code: 2, stderr })}\n`);
          next();
        }
        delegates.delete(environment);
        resolve();
      });
    });
    worker = {
      run: (file) =>
        new Promise((resolve) => {
          waiting.push({ file, resolve });
          child.stdin.write(`${file}\n`);
        }),
      close: () => {
        child.stdin.end();
        return ended;
      },
    };
    delegates.set(environment, worker);
    return worker;
  }
}
