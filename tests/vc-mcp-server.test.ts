/**
 * vc-mcp: vc-test's runTests, getTestResults and getCoverageGaps tools, on a project written to the OS temp dir.
 * Why: an agent on a vc-test project needs the runner the project's own tests use: a `*.test.md` run and its coverage counted, an edit always seen, a coded error rather than a crash, and no way to pass an option through a filter.
 * Shows: the three tool names; counts and failure messages; filters; edits seen and staleness reported; runs serialized; unhandled rejections and load failures as run errors; bad filters refused; coverage gaps, from a pooled run the project's floors do not fail; a Markdown test run and its coverage counted; a coded error when no map is written and when the run cannot start; disposeAsync ending a run in progress; serveVcMcp on stdio.
 * See: scripts/vc-test/mcp.mjs, docs/vc-test.md
 */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { coverageGaps, createVcMcp, serveVcMcp, VC_MCP_ACTIONS } from '../scripts/vc-test/mcp.mjs';
import { createActionFilter } from '../src/action-filter';
import { createMcpHandler } from '../src/mcp';
import { mcpClient } from '../src/vitest-pure';

const CART = 'export function add(qty) {\n  if (qty < 0) {\n    throw new Error("negative");\n  }\n  return qty + 1;\n}\nexport function unused(x) {\n  return x ? 1 : 2;\n}\n';
const CART_TEST = "import { expect, it } from 'vitest';\nimport { add } from '../src/cart.js';\nit('adds one', () => expect(add(1)).toBe(2));\n";
const FAIL_TEST = "import { expect, it } from 'vitest';\nit('is wrong on purpose', () => expect(1).toBe(2));\nit.skip('is not written yet', () => {});\n";

const roots: string[] = [];

/** A project in the OS temp dir, vite linked from this repository: vc-test needs no other package. */
function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vc-mcp-')));
  roots.push(root);
  const all = { 'package.json': '{"name":"fixture","private":true,"type":"module"}\n', ...files };
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(join(process.cwd(), 'node_modules', 'vite'), join(root, 'node_modules', 'vite'));
  return root;
}

type Server = ReturnType<typeof createVcMcp>;
let root: string;
let server: Server;
let mcp: ReturnType<typeof mcpClient>;
const tools = createActionFilter([{ any: VC_MCP_ACTIONS.map((action) => ({ exact: { action } })) }]);
const json = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text);
const clientOf = (other: Server) => mcpClient(createMcpHandler(other.bus as never, { actionFilter: tools }));

beforeAll(() => {
  root = project({ 'src/cart.js': CART, 'tests/cart.test.js': CART_TEST, 'tests/fail.test.js': FAIL_TEST });
  server = createVcMcp({ root });
  mcp = clientOf(server);
});

afterAll(async () => {
  await server?.disposeAsync();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('the tools an agent sees', () => {
  it('lists the three tools, by their camelCase action names', async () => {
    expect(await mcp.toolNames()).toEqual(['runTests', 'getTestResults', 'getCoverageGaps']);
  });

  it('getTestResults before any run is a coded tool error', async () => {
    const fresh = createVcMcp({ root });
    try {
      expect(await clientOf(fresh).call('getTestResults')).toBeToolError(/test:missing:run/);
    } finally {
      await fresh.disposeAsync();
    }
  });
});

describe('runTests and getTestResults', () => {
  it('runs every test file and reports counts and each failure by its message alone, no error name and no stack', async () => {
    const run = json(await mcp.call('runTests', { target: {} }));
    expect(run).toMatchObject({ files: 2, passed: 1, failed: 1, skipped: 1, errors: [] });
    expect(run.failures).toEqual([{ file: 'tests/fail.test.js', test: 'is wrong on purpose', message: 'expected 1 to be 2 // Object.is equality' }]);
  });

  it('runs only the files the filters select', async () => {
    expect(json(await mcp.call('runTests', { target: { files: ['tests/cart.test.js'] } }))).toMatchObject({ files: 1, passed: 1, failed: 0 });
  });

  it('a re-run sees an edited test file and an edited source file, and getTestResults says when it is stale', async () => {
    writeFileSync(join(root, 'tests/cart.test.js'), CART_TEST.replace('toBe(2)', 'toBe(3)'));
    // Each sleep after a write gives fs.watch time to report it.
    await sleep(300);
    expect(json(await mcp.call('runTests', { target: { files: ['tests/cart.test.js'] } }))).toMatchObject({ passed: 0, failed: 1 });
    expect(json(await mcp.call('getTestResults'))).toMatchObject({ failed: 1, stale: false, changedSince: [] });

    writeFileSync(join(root, 'src/cart.js'), CART.replace('return qty + 1;', 'return qty + 2;'));
    await sleep(300);
    expect(json(await mcp.call('getTestResults'))).toMatchObject({ stale: true, changedSince: ['src/cart.js'] });
    expect(json(await mcp.call('runTests', { target: { files: ['tests/cart.test.js'] } }))).toMatchObject({ passed: 1, failed: 0 });

    writeFileSync(join(root, 'tests/cart.test.js'), CART_TEST);
    writeFileSync(join(root, 'src/cart.js'), CART);
    await sleep(300);
  });

  it('parallel calls run one at a time and each gets its own result', async () => {
    const [all, one] = await Promise.all([mcp.call('runTests', { target: {} }), mcp.call('runTests', { target: { files: ['tests/fail.test.js'] } })]);
    expect(json(all)).toMatchObject({ files: 2, passed: 1, failed: 1 });
    expect(json(one)).toMatchObject({ files: 1, passed: 0, failed: 1 });
  });

  it('getTestResults sent right after a runTests waits for that run', async () => {
    const [run, results] = await Promise.all([mcp.call('runTests', { target: { files: ['tests/cart.test.js'] } }), mcp.call('getTestResults')]);
    expect(json(results)).toMatchObject({ ...json(run), stale: false });
  });

  it('a rejection nobody handled is an error of the run, with its message, and not a failed test', async () => {
    writeFileSync(join(root, 'tests/late.test.js'), "import { it } from 'vitest';\nit('leaves a rejection behind', () => { Promise.reject(new Error('rejected with no handler')); });\n");
    try {
      const run = json(await mcp.call('runTests', { target: { files: ['tests/late.test.js'] } }));
      expect(run.errors).toEqual(['rejected with no handler']);
      expect(run).toMatchObject({ passed: 1, failed: 0 });
    } finally {
      rmSync(join(root, 'tests/late.test.js'));
    }
  });

  it('a file that fails to load is an error of the run, not a crash', async () => {
    writeFileSync(join(root, 'tests/broken.test.js'), "import { nope } from './missing.js';\n");
    try {
      const run = json(await mcp.call('runTests', { target: { files: ['tests/broken.test.js'] } }));
      expect(run.files).toBe(1);
      expect(run.errors).toEqual([expect.stringContaining('tests/broken.test.js:')]);
    } finally {
      rmSync(join(root, 'tests/broken.test.js'));
    }
  });
});

describe('what an agent cannot pass', () => {
  it('target.files that is not a short list of filters, or a filter that reads as an option, is refused before anything runs', async () => {
    for (const files of ['tests', [1], [''], ['--config=/tmp/elsewhere.js'], ['-t'], Array.from({ length: 101 }, (_, i) => `f${i}`), ['x'.repeat(1001)]]) {
      for (const tool of ['runTests', 'getCoverageGaps']) {
        expect(await mcp.call(tool, { target: { files } }), `${tool} ${JSON.stringify(files).slice(0, 40)}`).toBeToolError(/test:invalid:files/);
      }
    }
  });
});

describe('getCoverageGaps', () => {
  it('lists uncovered lines, functions and branch arms per source file, and nothing of the tests or the runner', async () => {
    const { files } = json(await mcp.call('getCoverageGaps', { target: {} }));
    expect(files).toEqual([
      {
        file: 'src/cart.js',
        uncoveredLines: '3, 8',
        uncoveredFunctions: ['unused (line 7)'],
        uncoveredBranches: [
          { line: 2, type: 'if', uncoveredArms: [0], arms: 2 },
          { line: 8, type: 'cond-expr', uncoveredArms: [0, 1], arms: 2 },
        ],
      },
    ]);
  });

  it('filters select the tests that produce the coverage, and a source file no selected test imports is not listed', async () => {
    expect(json(await mcp.call('getCoverageGaps', { target: { files: ['tests/fail.test.js'] } }))).toEqual({ files: [] });
  });

  // Two files run in the pool, whose parent once wrote the config's reports and judged its thresholds whatever
  // --coverage-raw said: no map, and a gap list refused by floors meant for the whole suite.
  it('a pooled run lists the gaps whatever floors the project sets, and writes none of its reports', async () => {
    const floored = project({
      'vitest.config.js': "export default { test: { coverage: { reporter: ['json-summary'], thresholds: { lines: 100, functions: 100, branches: 100, statements: 100 } } } };\n",
      'src/cart.js': CART,
      'tests/cart.test.js': CART_TEST,
      'tests/fail.test.js': FAIL_TEST,
    });
    const other = createVcMcp({ root: floored });
    try {
      const { files } = json(await clientOf(other).call('getCoverageGaps', { target: {} }));
      expect(files.map((f: { file: string }) => f.file)).toEqual(['src/cart.js']);
      const { existsSync } = await import('node:fs');
      expect(existsSync(join(floored, 'coverage'))).toBe(false);
    } finally {
      await other.disposeAsync();
    }
  });

  it('a run that writes no map is a coded tool error carrying the error lines of the run', async () => {
    const broken = project({ 'vitest.config.js': "throw new Error('config broke at nowhere.js');\n", 'tests/a.test.js': FAIL_TEST });
    const other = createVcMcp({ root: broken, config: join(broken, 'vitest.config.js') });
    try {
      const result = await clientOf(other).call('getCoverageGaps');
      expect(result).toBeToolError(/test:missing:coverage/);
      expect(result.content[0].text).toContain('nowhere.js');
    } finally {
      await other.disposeAsync();
    }
  });

  it('a run that cannot start is a coded tool error with the spawn error, and the server still answers', async () => {
    const moving = project({ 'src/cart.js': CART, 'tests/cart.test.js': CART_TEST });
    const other = createVcMcp({ root: moving });
    try {
      const client = clientOf(other);
      renameSync(moving, `${moving}-moved`);
      roots.push(`${moving}-moved`);
      let result: Awaited<ReturnType<typeof client.call>> | 'no answer';
      try {
        result = await Promise.race([client.call('getCoverageGaps'), sleep(15_000).then(() => 'no answer' as const)]);
      } finally {
        renameSync(`${moving}-moved`, moving);
      }
      expect(result).not.toBe('no answer');
      expect(result).toBeToolError(/test:missing:coverage/);
      expect((result as { content: { text: string }[] }).content[0].text).toContain('ENOENT');
      expect(await client.call('getTestResults')).toBeToolError(/test:missing:run/);
    } finally {
      await other.disposeAsync();
    }
  });

  it('disposeAsync ends a run in progress: the call settles at once, as a coded tool error', async () => {
    const slow = project({ 'src/cart.js': CART, 'tests/slow.test.js': "import { expect, it } from 'vitest';\nimport { add } from '../src/cart.js';\nit('takes a while', async () => { await new Promise((r) => setTimeout(r, 20000)); expect(add(1)).toBe(2); }, 60000);\n" });
    const other = createVcMcp({ root: slow });
    const pending = clientOf(other).call('getCoverageGaps');
    await sleep(500); // the child is spawned as the task starts
    await other.disposeAsync();
    const result = await Promise.race([pending, sleep(5_000).then(() => 'still running' as const)]);
    expect(result).not.toBe('still running');
    expect(result).toBeToolError(/test:missing:coverage/);
  });
});

describe('coverageGaps, the reader of the coverage map', () => {
  it('leaves out a file with nothing uncovered, lists each line of a statement over several, and no branch whose arms all ran', () => {
    const loc = (start: number, end = start) => ({ start: { line: start }, end: { line: end } });
    expect(
      coverageGaps(
        {
          '/app/src/full.js': { s: { 0: 1 }, statementMap: { 0: loc(1) }, f: {}, fnMap: {}, b: { 0: [2, 1] }, branchMap: { 0: { type: 'if', loc: loc(1) } } },
          '/app/src/part.js': {
            s: { 0: 0, 1: 0, 2: 1 },
            statementMap: { 0: loc(4, 6), 1: loc(9), 2: loc(10) },
            f: { 0: 0 },
            fnMap: { 0: { name: 'later', loc: loc(4) } },
            b: { 0: [1, 1] },
            branchMap: { 0: { type: 'if', loc: loc(10) } },
          },
        },
        '/app',
      ),
    ).toEqual([{ file: 'src/part.js', uncoveredLines: '4-6, 9', uncoveredFunctions: ['later (line 4)'], uncoveredBranches: [] }]);
  });
});

describe('a test file written in Markdown', () => {
  it('runs, and counts toward the coverage', async () => {
    const markdown = project({
      'src/cart.js': CART,
      'tests/cart.test.md': "# Cart\n\n```js\nimport { expect, it } from 'vitest';\nimport { add, unused } from '../src/cart.js';\n```\n\nA negative quantity is refused:\n\n```js\nit('refuses a negative quantity', () => expect(() => add(-1)).toThrow('negative'));\nit('adds one', () => expect(add(1)).toBe(2));\nit('answers 1 or 2', () => expect([unused(1), unused(0)]).toEqual([1, 2]));\n```\n",
    });
    const other = createVcMcp({ root: markdown });
    try {
      const client = clientOf(other);
      expect(json(await client.call('runTests'))).toMatchObject({ files: 1, passed: 3, failed: 0, errors: [] });
      expect(json(await client.call('getCoverageGaps'))).toEqual({ files: [] });
    } finally {
      await other.disposeAsync();
    }
  });
});

describe('serveVcMcp', () => {
  it('allows every tool, deliberately: all three listed on stdio, and its dispose detaches it', async () => {
    const cwd = process.cwd();
    process.chdir(root);
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => {
      written.push(s);
      return true;
    }) as never);
    try {
      const dispose = serveVcMcp();
      process.stdin.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
      await vi.waitFor(() => expect(written).toHaveLength(1));
      await dispose();
    } finally {
      write.mockRestore();
      process.chdir(cwd);
    }
    expect(JSON.parse(written[0]!).result.tools.map((t: { name: string }) => t.name)).toEqual(['runTests', 'getTestResults', 'getCoverageGaps']);
  });
});
