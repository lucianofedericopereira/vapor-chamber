/**
 * vc-mcp: vc-test as MCP tools, for an agent working on a project vc-test runs.
 *
 * Each call runs `cli.mjs run` on the project, so a run sees every file
 * vc-test sees, a Markdown test (`*.test.md`, and a `.crucible.md` holding `js`
 * or `ts`) among them, and its coverage is the coverage
 * the project's own vc-test run measures.
 *
 * - `runTests` runs test files (all, or the `files` filters) and returns
 *   counts and each failure's message, from vc-test's JSON report;
 * - `getTestResults` returns the last run again, and which files changed
 *   since, so an agent knows when it is stale;
 * - `getCoverageGaps` runs the tests with coverage and lists per source file
 *   the uncovered lines, functions and branch arms.
 *
 * WHAT AN AGENT CAN CHOOSE, AND WHAT IT CANNOT. The project root and the config
 * are fixed by whoever starts the server. An agent passes only `files`:
 * filters among the test files the project's config already includes. A
 * filter that starts with `-` is refused, because it goes on vc-test's command
 * line, where it would be read as an option.
 *
 * EVERY RUN IS COLD. vc-test gives each test file a fresh module runner, and
 * each call is a fresh vc-test, so an edit is always seen and nothing is
 * invalidated by hand; the file watcher is there for `getTestResults` alone.
 *
 * COVERAGE IS THE RAW MAP. `--coverage-raw` writes the istanbul map and runs
 * no reporter and no threshold: a gap list over a few files is not a run the
 * project's floors judge.
 *
 * vc-test's output goes nowhere: on stdio, stdout is the protocol.
 *
 * @example
 * // an MCP client's server entry, in the project root
 * { "command": "npx", "args": ["vc-mcp"] }
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAsyncSchemaCommandBus } from 'vapor-chamber';
import { serveMcpStdio } from 'vapor-chamber/mcp';

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));

const DOCS = 'https://github.com/lucianofedericopereira/vapor-chamber/blob/main/docs/vc-test.md';

/** What each refusal means, and what to do about it. */
const CATALOGUE = {
  'test:invalid:files': {
    why: 'target.files must be a list of at most 100 non-empty file filters, none starting with "-"',
    fix: 'pass file filters relative to the project root, or omit target.files to run every test file',
  },
  'test:missing:run': {
    why: 'no runTests call has finished in this server yet',
    fix: 'call runTests first',
  },
  'test:missing:coverage': {
    why: 'the coverage run wrote no coverage map',
    fix: 'read the error lines above; check that the suite starts with `vc-test run`',
  },
};

/** A coded refusal: `code` to switch on, `why`, `fix` and a `docs` link, as the library's diagnostics carry them. */
export class VcMcpError extends Error {
  constructor(code, detail = '') {
    const { why, fix } = CATALOGUE[code];
    super(`[vc-mcp] ${code}: ${why}${detail}\n  fix: ${fix}\n  docs: ${DOCS}`);
    this.name = 'VcMcpError';
    this.code = code;
    this.why = why;
    this.fix = fix;
    this.docs = DOCS;
  }
}

/** The tools, as a bus schema: `tools/list` is derived from it. */
export const VC_MCP_SCHEMA = {
  runTests: {
    description:
      'Run test files with vc-test: all of them, or those matching target.files (file filters, relative to the project root). Returns counts and every failure with its message.',
    target: { files: 'any' },
  },
  getTestResults: {
    description: 'The last runTests result again, with the files changed since it ran (stale when any did).',
  },
  getCoverageGaps: {
    description:
      'Run the tests (all, or target.files) once with coverage and list, per source file, the uncovered lines, functions and branch arms.',
    target: { files: 'any' },
  },
};

/** Every tool name. */
export const VC_MCP_ACTIONS = Object.keys(VC_MCP_SCHEMA);

const MAX_FILTERS = 100;
const MAX_FILTER_LENGTH = 1000;

/** `target.files` as filters, or a coded refusal. Absent means every test file. */
function filtersOf(target) {
  const files = target?.files;
  if (files === undefined) return [];
  const ok =
    Array.isArray(files) &&
    files.length <= MAX_FILTERS &&
    files.every((f) => typeof f === 'string' && f.length > 0 && f.length <= MAX_FILTER_LENGTH && !f.startsWith('-'));
  if (!ok) throw new VcMcpError('test:invalid:files');
  return files;
}

/** `"3, 8-9"` from a set of line numbers. */
function ranges(lines) {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i];
    let end = start;
    while (sorted[i + 1] === end + 1) end = sorted[++i];
    out.push(start === end ? `${start}` : `${start}-${end}`);
  }
  return out.join(', ');
}

/**
 * The gaps in an istanbul `coverage-final.json`, per source file, files with
 * none left out: the uncovered statement lines as ranges (`"3, 8-9"`, a
 * statement over several lines naming each), the functions never called, by
 * name and line, and each branch with an arm that never ran.
 */
export function coverageGaps(report, root) {
  const gaps = [];
  for (const [path, c] of Object.entries(report)) {
    const lines = Object.entries(c.s)
      .filter(([, n]) => n === 0)
      .flatMap(([k]) => {
        const { start, end } = c.statementMap[k];
        return Array.from({ length: end.line - start.line + 1 }, (_, i) => start.line + i);
      });
    const functions = Object.entries(c.f)
      .filter(([, n]) => n === 0)
      .map(([k]) => `${c.fnMap[k].name} (line ${c.fnMap[k].loc.start.line})`);
    const branches = Object.entries(c.b).flatMap(([k, counts]) => {
      const uncoveredArms = counts.flatMap((n, arm) => (n === 0 ? [arm] : []));
      if (uncoveredArms.length === 0) return [];
      return [{ line: c.branchMap[k].loc.start.line, type: c.branchMap[k].type, uncoveredArms, arms: counts.length }];
    });
    if (lines.length + functions.length + branches.length === 0) continue;
    gaps.push({ file: relative(root, path), uncoveredLines: ranges(lines), uncoveredFunctions: functions, uncoveredBranches: branches });
  }
  return gaps;
}

// A child of this process is not part of a run that started this process.
const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(VITEST|TEST$|NODE_ENV$)/.test(key)));

/**
 * An error's message alone: vc-test's report holds the stack,
 * `AssertionError: expected 1 to be 2` and its frames, and an agent wants the
 * sentence, so the frames and the leading error name come off.
 */
const messageOf = (text) =>
  String(text)
    .split('\n')
    .filter((line) => !/^\s+at /.test(line))
    .join('\n')
    .replace(/^(?:[A-Za-z_$][\w$]*)?(?:Error|Exception): /, '')
    .trim();

/**
 * A run's answer from vc-test's JSON report. An unhandled error, which the
 * report lists as a failed entry of its file, and a file that failed to load
 * are errors of the run, not failed tests: no test of the agent's failed.
 */
function summarize(report, root) {
  const run = { files: 0, passed: 0, failed: 0, skipped: 0, failures: [], errors: [] };
  for (const result of report.testResults) {
    run.files++;
    const file = relative(root, result.name);
    if (result.assertionResults.length === 0 && result.message) run.errors.push(`${file}: ${messageOf(result.message)}`);
    for (const test of result.assertionResults) {
      const message = test.failureMessages.map(messageOf).join('\n');
      if (test.title.startsWith('vc-test: unhandled')) run.errors.push(message);
      else if (test.status === 'passed') run.passed++;
      else if (test.status === 'failed') {
        run.failed++;
        run.failures.push({ file, test: test.fullName, message });
      } else run.skipped++;
    }
  }
  return run;
}

/**
 * Start the server: a file watcher and a schema bus whose handlers are the
 * three tools. Serve `bus` with `createMcpHandler` or `serveMcpStdio`, passing
 * an `actionFilter` that allows the tools ({@link VC_MCP_ACTIONS}, or fewer).
 *
 * @param {{ root?: string, config?: string }} [options] the project root (default: the working directory) and a config file, as `--config` takes it
 */
export function createVcMcp(options = {}) {
  const root = resolve(options.root ?? process.cwd());

  const changed = new Set();
  const watcher = watch(root, { recursive: true }, (_event, name) => {
    if (name && !/(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(name)) changed.add(join(root, name));
  });

  // One run at a time: parallel tool calls wait their turn.
  let queue = Promise.resolve();
  const serial = (task) => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  let last;
  // The run in progress, ended by disposeAsync so no child outlives the server.
  let running;

  /** vc-test on the project, its JSON report in `dir`; resolves to the run's stderr. */
  function vcTest(dir, filters, extra) {
    const args = [CLI, 'run', '--reporter=json', '--outputFile', join(dir, 'report.json'), ...extra, ...(options.config === undefined ? [] : ['--config', options.config]), ...filters];
    return new Promise((done) => {
      let text = '';
      const child = (running = spawn(process.execPath, args, { cwd: root, env: childEnv(), stdio: ['ignore', 'ignore', 'pipe'] }));
      child.stderr.on('data', (chunk) => {
        text += chunk;
      });
      // A spawn that fails (the root gone) emits 'error'; with no listener Node
      // throws it and a stdio server dies. Its message joins the run's errors.
      child.on('error', (e) => {
        running = undefined;
        done(`${text}\nerror: ${e.message}`);
      });
      child.on('close', () => {
        running = undefined;
        done(text);
      });
    });
  }

  /** The lines of a run's stderr that say what went wrong, for a coded error. */
  const errorLines = (stderr) =>
    `: ${stderr
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /error/i.test(line))
      .slice(0, 3)
      .join(' | ')}`;

  /** A scratch directory for one run, removed when it ends. */
  async function inScratch(work) {
    const dir = mkdtempSync(join(tmpdir(), 'vc-mcp-'));
    try {
      return await work(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const bus = createAsyncSchemaCommandBus(VC_MCP_SCHEMA);

  bus.register('runTests', (cmd) => {
    const filters = filtersOf(cmd.target);
    return serial(() =>
      inScratch(async (dir) => {
        changed.clear();
        const stderr = await vcTest(dir, filters, []);
        const report = join(dir, 'report.json');
        if (!existsSync(report)) return { files: 0, passed: 0, failed: 0, skipped: 0, failures: [], errors: [messageOf(stderr) || 'vc-test wrote no report'] };
        last = summarize(JSON.parse(readFileSync(report, 'utf8')), root);
        return last;
      }),
    );
  });

  // Queued too: an MCP client sends calls concurrently, and a runTests sent just
  // before must finish before its result is "the last run".
  bus.register('getTestResults', () =>
    serial(async () => {
      if (last === undefined) throw new VcMcpError('test:missing:run');
      // `changed` was emptied when that run started, so it holds what changed since.
      const stale = [...changed].map((file) => relative(root, file));
      return { ...last, stale: stale.length > 0, changedSince: stale };
    }),
  );

  bus.register('getCoverageGaps', (cmd) => {
    const filters = filtersOf(cmd.target);
    return serial(() =>
      inScratch(async (dir) => {
        const raw = join(dir, 'coverage');
        const stderr = await vcTest(dir, filters, ['--coverage-raw', raw]);
        const map = join(raw, 'coverage-final.json');
        if (!existsSync(map)) throw new VcMcpError('test:missing:coverage', errorLines(stderr));
        return { files: coverageGaps(JSON.parse(readFileSync(map, 'utf8')), root) };
      }),
    );
  });

  return {
    bus,
    async disposeAsync() {
      // A run in progress ends with the server: a coverage call answers
      // test:missing:coverage, as a run that wrote no map.
      running?.kill();
      watcher.close();
    },
  };
}

/**
 * {@link createVcMcp}, served over stdio with every tool allowed. Returns its
 * async dispose: it detaches from stdin and ends a run in progress.
 */
export function serveVcMcp(options = {}) {
  const server = createVcMcp(options);
  const dispose = serveMcpStdio(server.bus, { actionFilter: () => true, serverName: 'vc-mcp' });
  return async () => {
    dispose();
    await server.disposeAsync();
  };
}
