/**
 * vc-test as a Crucible worker: `cli.mjs --crucible-worker`, files on stdin, Crucible's event stream on stdout.
 * Why: Crucible (the same author's runner) runs a project's JavaScript files on warm workers that speak its protocol
 * (its crates/js/PROTOCOL.md); vc-test speaking it puts this suite in a Crucible run, its live map and its coverage.
 * Shows: the events and outcomes a file comes to, the filter, a broken file, a test that drives process.stdin, a
 * second environment on a worker of its own, and the raw V8 coverage under CRUCIBLE_JS_COVERAGE.
 * See: scripts/vc-test/crucible.mjs, docs/vc-test.md (Crucible)
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const REPO = process.cwd();
const CLI = join(REPO, 'scripts/vc-test/cli.mjs');
const roots: string[] = [];

// The rules the worker writes by: Crucible hands its own rules.json; these are its events' part.
const RULES = { events: { version: 1, names: ['suite:start', 'test:start', 'test:output', 'test:finish', 'suite:finish'], envelope: ['ver', 'event', 'ts', 'seq'] } };

function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vc-test-crucible-')));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), '{"name":"vc-test-crucible","private":true,"type":"module"}\n');
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(join(REPO, 'node_modules', 'vite'), join(root, 'node_modules', 'vite'));
  writeFileSync(join(root, 'rules.json'), JSON.stringify(RULES));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

// The child must not believe it is a worker of this run.
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(VITEST|TEST$|NODE_ENV$|VC_|CRUCIBLE_)/.test(key)));

type Line = Record<string, unknown>;

/**
 * Runs a worker on `files` as Crucible does: the next file only once the last one's done line came, stdin closed
 * after them; every stdout line parsed.
 */
function worker(root: string, files: string[], filter = '', env: Record<string, string> = {}): Promise<{ lines: Line[]; status: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, '--crucible-worker', join(root, 'rules.json'), root, filter], { cwd: root, env: { ...childEnv, ...env } });
    const lines: Line[] = [];
    let stderr = '';
    let pending = '';
    const left = [...files];
    const next = () => {
      const file = left.shift();
      if (file === undefined) child.stdin.end();
      else child.stdin.write(`${file}\n`);
    };
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the worker stalled; it said:\n${lines.map((l) => JSON.stringify(l)).join('\n')}`));
    }, 60_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.on('data', (chunk) => {
      pending += chunk;
      for (let at = pending.indexOf('\n'); at !== -1; at = pending.indexOf('\n')) {
        const line = JSON.parse(pending.slice(0, at)) as Line;
        pending = pending.slice(at + 1);
        lines.push(line);
        if (line.worker === 'ready' || line.worker === 'done') next();
      }
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ lines, status, stderr });
    });
  });
}

const finishes = (lines: Line[]) => lines.filter((l) => l.event === 'test:finish');
const outcomes = (lines: Line[]) => Object.fromEntries(finishes(lines).map((l) => [l.id, l.outcome]));
const done = (lines: Line[]) => lines.filter((l) => l.worker === 'done');

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const OUTCOMES = `import { describe, expect, it } from 'vitest';
describe('a', () => {
  it('passes', () => { expect(1).toBe(1); });
  it('fails', () => { expect(1).toBe(2); });
  it('errors', () => { throw new TypeError('boom'); });
  it.skip('skipped', () => {});
  it.todo('later');
  it('asserts nothing', () => {});
  it('prints and fails', () => { console.log('said in the test'); expect(1).toBe(2); });
});
`;

describe('the protocol', () => {
  it('says ready, then each file as suite:start, its tests, suite:finish and a done line', async () => {
    const root = project({ 'tests/outcomes.test.ts': OUTCOMES });
    const { lines, status } = await worker(root, ['tests/outcomes.test.ts']);
    expect(status).toBe(0);
    expect(lines[0]).toEqual({ worker: 'ready', via: 'vc-test' });
    const events = lines.filter((l) => 'event' in l);
    for (const [index, line] of events.entries()) {
      expect(Object.keys(line).slice(0, 4)).toEqual(['ver', 'event', 'ts', 'seq']);
      expect(line.seq).toBe(index + 1);
    }
    expect(events[0]).toMatchObject({ event: 'suite:start', file: 'tests/outcomes.test.ts' });
    expect(outcomes(lines)).toEqual({
      'tests/outcomes.test.ts::a > passes': 'pass',
      'tests/outcomes.test.ts::a > fails': 'fail',
      'tests/outcomes.test.ts::a > errors': 'error',
      'tests/outcomes.test.ts::a > skipped': 'skip',
      'tests/outcomes.test.ts::a > later': 'incomplete',
      'tests/outcomes.test.ts::a > asserts nothing': 'risky',
      'tests/outcomes.test.ts::a > prints and fails': 'fail',
    });
    // Every test:finish follows its own test:start.
    for (const finish of finishes(lines)) {
      const at = lines.indexOf(finish);
      expect(lines.slice(0, at).some((l) => l.event === 'test:start' && l.id === finish.id)).toBe(true);
    }
    expect(lines.find((l) => l.event === 'test:output')).toMatchObject({ id: 'tests/outcomes.test.ts::a > prints and fails', output: expect.stringContaining('said in the test') });
    expect(finishes(lines).find((l) => l.id === 'tests/outcomes.test.ts::a > fails')).toMatchObject({ assertions: 1, message: expect.stringContaining('expected 1 to be 2') });
    expect(lines.find((l) => l.event === 'suite:finish')).toMatchObject({ counts: { pass: 1, fail: 2, error: 1, skip: 1, incomplete: 1, risky: 1 }, left_out: 0 });
    expect(done(lines)).toEqual([{ worker: 'done', file: 'tests/outcomes.test.ts', code: 0, stderr: '' }]);
  });

  it('leaves out the tests the filter does not take, as left_out, with no record', async () => {
    const root = project({ 'tests/outcomes.test.ts': OUTCOMES });
    const { lines } = await worker(root, ['tests/outcomes.test.ts'], 'a > pass');
    expect(outcomes(lines)).toEqual({ 'tests/outcomes.test.ts::a > passes': 'pass' });
    expect(lines.find((l) => l.event === 'suite:finish')).toMatchObject({ left_out: 6 });
  });

  it('reports a file that does not load as broken (code 2) and goes on to the next', async () => {
    const root = project({ 'tests/ok.test.ts': "import { expect, it } from 'vitest';\nit('runs', () => { expect(1).toBe(1); });\n" });
    const { lines, status } = await worker(root, ['tests/missing.test.ts', 'tests/ok.test.ts']);
    expect(status).toBe(0);
    const [missing, ok] = done(lines);
    expect(missing).toMatchObject({ file: 'tests/missing.test.ts', code: 2, stderr: expect.stringContaining('ENOENT') });
    expect(ok).toMatchObject({ file: 'tests/ok.test.ts', code: 0 });
  });
});

describe('what a worker shares between files', () => {
  it('a test that drives process.stdin does not take the next file (src/mcp.ts tests do)', async () => {
    // Control for the cause: the next file's line arrives on the real stdin; a file that took it stalled the worker.
    const root = project({
      'tests/stdin.test.ts': "import { expect, it } from 'vitest';\nit('drives stdin', () => {\n  process.stdin.on('data', () => {});\n  process.stdin.emit('data', 'not a file\\n');\n  process.stdin.pause();\n  expect(1).toBe(1);\n});\n",
      'tests/after.test.ts': "import { expect, it } from 'vitest';\nit('still runs', () => { expect(1).toBe(1); });\n",
    });
    const { lines, status } = await worker(root, ['tests/stdin.test.ts', 'tests/after.test.ts']);
    expect(status).toBe(0);
    expect(done(lines).map((l) => [l.file, l.code])).toEqual([
      ['tests/stdin.test.ts', 0],
      ['tests/after.test.ts', 0],
    ]);
    expect(outcomes(lines)['tests/after.test.ts::still runs']).toBe('pass');
  });

  it('a file of another environment runs on a worker of its own, so the files of the first keep theirs', async () => {
    // vc-test's own rule (cli.mjs, runPool): a process is one environment for its life. Broken here at first: with
    // this suite's setup file, a happy-dom file and then node files in one process failed 553 tests
    // (shallowRef is not a function). Each file says which process ran it.
    const says = (name: string, environment = '') =>
      `${environment}import { writeFileSync } from 'node:fs';\nimport { expect, it } from 'vitest';\nit('runs', () => {\n  writeFileSync(${JSON.stringify(`ran-${name}`)}, String(process.pid));\n  expect(typeof document).toBe(${JSON.stringify(environment === '' ? 'undefined' : 'object')});\n});\n`;
    const root = project({
      'tests/a.test.ts': says('a'),
      'tests/b.test.ts': says('b', '// @vitest-environment happy-dom\n'),
      'tests/c.test.ts': says('c'),
    });
    const { lines, status } = await worker(root, ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts']);
    expect(status).toBe(0);
    expect(Object.values(outcomes(lines))).toEqual(['pass', 'pass', 'pass']);
    const ran = (name: string) => readFileSync(join(root, `ran-${name}`), 'utf8');
    expect(ran('c')).toBe(ran('a'));
    expect(ran('b')).not.toBe(ran('a'));
    // One ready line: the delegate's own is kept back.
    expect(lines.filter((l) => l.worker === 'ready')).toHaveLength(1);
    expect(done(lines).map((l) => l.file)).toEqual(['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts']);
  });
});

describe('coverage under CRUCIBLE_JS_COVERAGE', () => {
  it("writes each file's V8 ranges per test, each source once by its hash", async () => {
    const root = project({
      'src/twice.ts': 'export function twice(n: number): number {\n  if (n < 0) {\n    throw new Error("negative");\n  }\n  return n * 2;\n}\n',
      'tests/one.test.ts': "import { expect, it } from 'vitest';\nimport { twice } from '../src/twice';\nit('doubles', () => { expect(twice(2)).toBe(4); });\n",
      'tests/two.test.ts': "import { expect, it } from 'vitest';\nimport { twice } from '../src/twice';\nit('doubles zero', () => { expect(twice(0)).toBe(0); });\n",
    });
    const dir = join(root, 'coverage.tmp');
    mkdirSync(dir);
    const { status } = await worker(root, ['tests/one.test.ts', 'tests/two.test.ts'], '', { CRUCIBLE_JS_COVERAGE: dir });
    expect(status).toBe(0);
    const raw = JSON.parse(readFileSync(join(dir, 'tests__one.test.ts.v8.json'), 'utf8')) as {
      scripts: Record<string, { path: string; source: string }>;
      tests: Record<string, { script: string; ranges: number[] }[]>;
    };
    expect(Object.keys(raw.tests)).toEqual(['tests/one.test.ts::doubles']);
    const twice = Object.entries(raw.scripts).find(([, s]) => s.path === 'src/twice.ts');
    expect(twice).toBeDefined();
    const [id, script] = twice!;
    expect(script.source).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, 'sources', script.source), 'utf8')).toContain('sourceMappingURL=data:application/json');
    const ranges = raw.tests['tests/one.test.ts::doubles'].find((entry) => entry.script === id)!.ranges;
    expect(ranges.length % 3).toBe(0);
    expect(ranges[2]).toBeGreaterThan(0);
    // The module both files evaluate anew is the same text: one source file for it.
    const two = JSON.parse(readFileSync(join(dir, 'tests__two.test.ts.v8.json'), 'utf8')) as typeof raw;
    expect(Object.values(two.scripts).find((s) => s.path === 'src/twice.ts')?.source).toBe(script.source);
    expect(existsSync(join(dir, 'sources'))).toBe(true);
    expect(readdirSync(join(dir, 'sources')).filter((hash) => hash === script.source)).toHaveLength(1);
  });
});
