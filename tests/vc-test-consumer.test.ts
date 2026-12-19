/**
 * vc-test on consumer projects: each a project in the OS temp dir, vc-test run on it in a subprocess, its JSON report read.
 * Why: a runner fix that only this repository's suite exercises proves nothing about a project shaped differently; the
 * panel that adopted vc-test (Vue SFCs, jsdom files, lazy routes, stores shared across tabs) found each of these.
 * Shows: each case passes on vc-test, and where a control is cheap, the same project without the setting fails.
 * See: docs/vc-test.md, tests/vitest-consumer.test.ts (the same harness, for Vitest)
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO = process.cwd();
const CLI = join(REPO, 'scripts/vc-test/cli.mjs');
const roots: string[] = [];

// A project in the OS temp dir, never under this repository. The packages in `links` are linked from this repository's
// node_modules; their real paths stay inside a node_modules, so Vite treats them as packages.
function project(files: Record<string, string>, links = ['vite']): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vc-test-consumer-')));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), '{"name":"vc-test-consumer","private":true,"type":"module"}\n');
  for (const dep of links) {
    mkdirSync(dirname(join(root, 'node_modules', dep)), { recursive: true });
    symlinkSync(join(REPO, 'node_modules', dep), join(root, 'node_modules', dep));
  }
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

// The child must not believe it is a worker of this run.
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(VITEST|TEST$|NODE_ENV$|VC_)/.test(key)));

type Outcome = { file: string; title: string; status: string; failure: string };
/** Per source file: covered and total statements, functions, branches and lines. */
type Coverage = Record<string, { s: [number, number]; f: [number, number]; b: [number, number]; l: [number, number] }>;
type Run = { status: number | null; outcomes: Outcome[]; output: string; timedOut: boolean; root: string; coverage?: Coverage };

type FileCoverage = { statementMap: Record<string, { start: { line: number } }>; s: Record<string, number>; f: Record<string, number>; b: Record<string, number[]> };

// The project's coverage/coverage-final.json (istanbul's JSON reporter), counted per file as the text summary
// counts it: a line is covered when a statement starting on it ran.
function readCoverage(root: string): Coverage {
  const file = join(root, 'coverage/coverage-final.json');
  if (!existsSync(file)) return {};
  const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, FileCoverage>;
  const pair = (counts: number[]): [number, number] => [counts.filter((n) => n > 0).length, counts.length];
  const coverage: Coverage = {};
  for (const [path, cov] of Object.entries(data)) {
    const lines = new Map<number, number>();
    for (const [id, statement] of Object.entries(cov.statementMap)) lines.set(statement.start.line, Math.max(lines.get(statement.start.line) ?? 0, cov.s[id]));
    coverage[relative(root, path)] = { s: pair(Object.values(cov.s)), f: pair(Object.values(cov.f)), b: pair(Object.values(cov.b).flat()), l: pair([...lines.values()]) };
  }
  return coverage;
}

// `cli.mjs run` in the project, every test's outcome read from the JSON report. A run still going after `limit` ms is
// killed and reported as timed out.
function runVcTest(root: string, args: string[] = [], limit = 60_000): Promise<Run> {
  const out = join(root, 'results.json');
  return new Promise((done) => {
    execFile(process.execPath, [CLI, 'run', '--reporter=json', `--outputFile=${out}`, ...args], { cwd: root, env: childEnv, timeout: limit, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const timedOut = error?.killed === true;
      const status = typeof error?.code === 'number' ? error.code : error ? null : 0;
      let outcomes: Outcome[] = [];
      if (existsSync(out)) {
        const report = JSON.parse(readFileSync(out, 'utf8')) as {
          testResults: { name: string; message: string; assertionResults: { title: string; status: string; failureMessages: string[] }[] }[];
        };
        outcomes = report.testResults.flatMap((file) =>
          file.assertionResults.length === 0
            ? [{ file: relative(root, file.name), title: '(file)', status: 'failed', failure: file.message }]
            : file.assertionResults.map((t) => ({ file: relative(root, file.name), title: t.title, status: t.status, failure: t.failureMessages.join('\n') })),
        );
      }
      done({ status, outcomes, output: `${stdout}\n${stderr}`, timedOut, root });
    });
  });
}

const failed = (run: Run) => run.outcomes.filter((o) => o.status !== 'passed').map((o) => `${o.file} ${o.title}: ${o.failure}`);
const passed = (run: Run, file: string) => run.outcomes.filter((o) => o.file === file && o.status === 'passed');

const CONFIG = (body = '{}', imports = '') => `import { defineConfig } from 'vite';\n${imports}export default defineConfig(${body});\n`;

const runs: Record<string, Promise<Run>> = {};

// A file that passes, so a run of two files goes through the pool.
const COUNT_FREE = `import { expect, it } from 'vitest';
it('passes', () => {
  expect(1).toBe(1);
});
`;

beforeAll(() => {
  // A file that leaves a Node handle open: a message port with a listener keeps the event loop alive.
  runs.openHandle = runVcTest(
    project({
      'vitest.config.js': CONFIG(),
      'tests/port.test.js': `import { expect, it } from 'vitest';
import { MessageChannel } from 'node:worker_threads';
it('leaves a port listening', () => {
  const { port1 } = new MessageChannel();
  port1.on('message', () => {});
  expect(port1).toBeTruthy();
});
`,
    }),
    [],
    90_000,
  );

  // A test that waits on a promise nothing will settle, with no timeout to end it: the event loop runs empty.
  const stranded = `import { expect, it } from 'vitest';
it('waits on a promise nothing settles', async () => {
  await new Promise(() => {});
  expect(true).toBe(true);
});
`;
  // Like the pooled case below: the limit only catches a hang; this is wall
  // clock for nested Vite servers under the full suite's load.
  runs.stranded = runVcTest(project({ 'vitest.config.js': CONFIG('{ test: { testTimeout: 0 } }'), 'tests/stranded.test.js': stranded }), [], 90_000);
  // The limit only catches a hang: the run it starts ends on its own report
  // (patch 0003) and fails on the stranded test (patch 0008). It is wall clock,
  // and this run starts nested Vite servers under the full suite's load, so 30 s
  // was a coin toss once four children compiled at once with coverage on.
  runs.strandedPooled = runVcTest(
    project({ 'vitest.config.js': CONFIG('{ test: { testTimeout: 0 } }'), 'tests/stranded.test.js': stranded, 'tests/fine.test.js': COUNT_FREE }),
    [],
    90_000,
  );

  // A package that imports a name only the project's alias resolves. Inlined, it goes through Vite and the alias; left
  // to Node, the name is not found.
  const inlined = (inline: boolean) =>
    project({
      'vitest.config.js': CONFIG(`{
  resolve: { alias: { '@here': new URL('./here.js', import.meta.url).pathname } },
  test: { ${inline ? "server: { deps: { inline: ['inl'] } }" : ''} },
}`),
      'here.js': "export const value = 'from-the-alias';\n",
      'node_modules/inl/package.json': '{"name":"inl","type":"module","exports":"./index.js"}\n',
      'node_modules/inl/index.js': "export { value } from '@here';\n",
      'tests/inline.test.js': `import { expect, it } from 'vitest';
import { value } from 'inl';
it('the inlined package sees the alias', () => {
  expect(value).toBe('from-the-alias');
});
`,
    });
  runs.inlined = runVcTest(inlined(true));
  runs.notInlined = runVcTest(inlined(false));

  // Two files in one process, in this order. The first leaves a channel that answers, as an open tab's store does,
  // and a timer that writes late, as a debounced save does. Under Vitest both die with the first file's process.
  runs.leftovers = runVcTest(
    project({
      'vitest.config.js': CONFIG(),
      'tests/a-leaves.test.js': `import { expect, it } from 'vitest';
it('leaves a channel answering and a timer pending', () => {
  const channel = new BroadcastChannel('vc-test-tab');
  channel.onmessage = () => channel.postMessage('an old tab answered');
  setTimeout(() => { globalThis.__lateWrite = true; }, 150);
  expect(channel.name).toBe('vc-test-tab');
});
`,
      'tests/b-arrives.test.js': `import { expect, it } from 'vitest';
it('hears no tab and sees no late write from the file before', async () => {
  const channel = new BroadcastChannel('vc-test-tab');
  const heard = [];
  channel.onmessage = (event) => heard.push(event.data);
  channel.postMessage('anyone there?');
  await new Promise((resolve) => setTimeout(resolve, 300));
  channel.close();
  expect({ heard, lateWrite: globalThis.__lateWrite }).toEqual({ heard: [], lateWrite: undefined });
});
`,
    }),
    ['--maxWorkers', '1'],
  );

  // A happy-dom project as an app's is: an SFC through @vitejs/plugin-vue, a stylesheet, a Node builtin and a CommonJS
  // package, each imported from a DOM file.
  const dom = (css: string) =>
    project(
      {
        'vitest.config.js': CONFIG(`{ plugins: [vue()], test: { environment: 'happy-dom'${css} } }`, "import vue from '@vitejs/plugin-vue';\n"),
        'Hello.vue': '<template><p class="hello">rendered for the DOM</p></template>\n',
        'look.css': '.hello { color: rebeccapurple; }\n',
        'node_modules/cjs-lib/package.json': '{"name":"cjs-lib","main":"index.js"}\n',
        'node_modules/cjs-lib/index.js': 'module.exports = { answer: 42 };\n',
        'tests/sfc.test.js': `import { expect, it } from 'vitest';
import { createApp } from 'vue';
import Hello from '../Hello.vue';
it('an SFC mounts with its DOM render', () => {
  const host = document.createElement('div');
  createApp(Hello).mount(host);
  expect(host.innerHTML).toBe('<p class="hello">rendered for the DOM</p>');
});
`,
        'tests/builtin.test.js': `import { expect, it } from 'vitest';
import { join } from 'node:path';
it('a Node builtin is Node\\'s, not a browser stub', () => {
  expect(join('a', 'b')).toBe('a/b');
});
`,
        'tests/cjs.test.js': `import { expect, it } from 'vitest';
import lib from 'cjs-lib';
it('a CommonJS package loads as Node loads it', () => {
  expect(lib.answer).toBe(42);
});
`,
        'tests/style.test.js': `import { expect, it } from 'vitest';
import '../look.css';
it('reads the stylesheet in the head', () => {
  const styles = [...document.head.querySelectorAll('style')].map((s) => s.textContent).join('');
  expect(styles).toContain('rebeccapurple');
});
`,
      },
      ['vite', 'vue', '@vitejs/plugin-vue'],
    );
  // Two DOM files in one process, each counting from a CommonJS package with state of its own. Node caches CommonJS by
  // path, which the per-file query of an ES module never reaches; under Vitest each file has its own process.
  const COUNT = (name: string) => `// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { next } from 'counter';
it('${name} counts from one', () => {
  expect(next()).toBe(1);
});
`;
  runs.commonjs = runVcTest(
    project({
      'vitest.config.js': CONFIG(),
      'node_modules/counter/package.json': '{"name":"counter","main":"index.js"}\n',
      'node_modules/counter/index.js': 'let n = 0;\nexports.next = () => ++n;\n',
      'tests/a-count.test.js': COUNT('the first file'),
      'tests/b-count.test.js': COUNT('the second file'),
    }),
    ['--maxWorkers', '1'],
  );

  // Coverage, with Vitest as the oracle: the same project measured by each. One source file reads
  // import.meta.env, which Vite writes into the module; both are imported from a node file and a DOM file, so
  // each runs on both environments.
  const covered = () =>
    project(
      {
        'vitest.config.js': CONFIG("{ test: { coverage: { provider: 'v8', include: ['src/**'], reporter: ['json'] } } }"),
        'src/mode.js': `export const mode = import.meta.env.MODE;
export function label(name) {
  if (name === '') return 'nameless';
  return \`\${name} (\${mode})\`;
}
export function unused(value) {
  return value * 2;
}
`,
        'src/math.js': `export function add(a, b) {
  return a + b;
}
export function sub(a, b) {
  return a - b;
}
`,
        'tests/node.test.js': `import { expect, it } from 'vitest';
import { label } from '../src/mode.js';
import { add } from '../src/math.js';
it('labels and adds', () => {
  expect(label('x')).toContain('x');
  expect(add(1, 2)).toBe(3);
});
`,
        'tests/dom.test.js': `// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { label } from '../src/mode.js';
import { sub } from '../src/math.js';
it('labels the nameless and subtracts', () => {
  expect(label('')).toBe('nameless');
  expect(sub(3, 2)).toBe(1);
});
`,
        // A source read as text: a module of its own, one string, under the source's path.
        'tests/raw.test.js': `import { expect, it } from 'vitest';
import text from '../src/math.js?raw';
it('reads a source as text', () => {
  expect(text).toContain('export function add');
});
`,
      },
      ['vite', 'vitest', '@vitest/coverage-v8', 'happy-dom'],
    );
  const vitestRoot = covered();
  runs.coverageVcTest = runVcTest(covered(), ['--coverage']).then(async (run) => ({ ...run, coverage: readCoverage(run.root) }));
  runs.coverageVitest = new Promise((done) => {
    execFile(process.execPath, [join(REPO, 'node_modules/vitest/vitest.mjs'), 'run', '--coverage'], { cwd: vitestRoot, env: childEnv, timeout: 60_000 }, (error, stdout, stderr) => {
      done({ status: typeof error?.code === 'number' ? error.code : error ? null : 0, outcomes: [], output: `${stdout}\n${stderr}`, timedOut: false, root: vitestRoot, coverage: readCoverage(vitestRoot) });
    });
  });

  // Tests written in Markdown: the js blocks are the code; a text block is prose, whatever it holds. The failing
  // test's expect is on line 25 of the Markdown, which is where the failure must point.
  runs.markdown = runVcTest(
    project({
      'vitest.config.js': CONFIG(),
      'src/sum.js': 'export const sum = (a, b) => a + b;\n',
      'tests/sum.test.md': `# Sum

What \`sum\` holds.

\`\`\`js
import { expect, it } from 'vitest';
import { sum } from '../src/sum.js';
\`\`\`

Two numbers add:

\`\`\`js
it('adds', () => {
  expect(sum(1, 2)).toBe(3);
});
\`\`\`

A block in another language is prose, whatever it holds:

\`\`\`text
it('is not a test', () => {});
\`\`\`
\`\`\`js
it('fails where the Markdown says', () => {
  expect(sum(1, 1)).toBe(3);
});
\`\`\`
`,
      'tests/dom.test.md': `A DOM file in Markdown.

\`\`\`js
// @vitest-environment happy-dom
import { expect, it } from 'vitest';

it('has a document', () => {
  expect(document.createElement('p').tagName).toBe('P');
});
\`\`\`
`,
    }),
  );

  // DOM values printed through a matcher's `this.utils.stringify`, each runner's own, into printed.json; and a failing
  // toBeNull on an element, whose message once walked the node's symbols into the whole window.
  const printed = () =>
    project(
      {
        'vitest.config.js': CONFIG(),
        'tests/printed.test.js': `// @vitest-environment happy-dom
import { writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';

let stringify;
expect.extend({
  grab() {
    stringify = this.utils.stringify;
    return { pass: true, message: () => '' };
  },
});

function element() {
  const el = document.createElement('div');
  el.className = 'copy';
  el.setAttribute('aria-hidden', 'true');
  el.append(Object.assign(document.createElement('span'), { textContent: 'a <b>' }), 'tail', document.createComment('note'), document.createElement('my-widget'));
  return el;
}

it('prints', () => {
  expect(0).grab();
  const el = element();
  const fragment = document.createDocumentFragment();
  fragment.append(document.createElement('b'));
  const deep = document.createElement('section');
  let at = deep;
  for (let i = 0; i < 12; i++) at = at.appendChild(document.createElement('div'));
  const host = document.createElement('div');
  host.attachShadow({ mode: 'open' }).append(document.createElement('i'));
  const big = Array.from({ length: 400 }, (_, i) => ({ index: i, name: 'item ' + i, nested: { a: [i, i + 1] } }));
  const values = {
    full: stringify(el),
    min: stringify(el, 10, { min: true }),
    depth1: stringify({ a: { b: el } }, 1),
    inObject: stringify({ el }),
    text: stringify(document.createTextNode('x')),
    comment: stringify(document.createComment('c')),
    fragment: stringify(fragment),
    list: stringify(el.childNodes),
    listMin: stringify(el.childNodes, 10, { min: true }),
    collection: stringify(el.children),
    attributes: stringify(el.attributes),
    dataset: stringify(document.createElement('p').dataset),
    deep: stringify(deep),
    shadow: stringify(host),
    big: stringify(big),
    tooLong: stringify([big, big, big]),
  };
  writeFileSync('printed.json', JSON.stringify(values));
});

it('fails on an element', () => {
  expect(element()).toBeNull();
});
`,
      },
      ['vite', 'vitest', 'happy-dom'],
    );
  runs.printedVcTest = runVcTest(printed());
  const printedVitestRoot = printed();
  runs.printedVitest = new Promise((done) => {
    execFile(process.execPath, [join(REPO, 'node_modules/vitest/vitest.mjs'), 'run'], { cwd: printedVitestRoot, env: childEnv, timeout: 60_000 }, (error, stdout, stderr) => {
      done({ status: typeof error?.code === 'number' ? error.code : error ? null : 0, outcomes: [], output: `${stdout}\n${stderr}`, timedOut: false, root: printedVitestRoot });
    });
  });

  runs.dom = runVcTest(dom(', css: { include: [/\\.css$/] }'));
  runs.domNoCss = runVcTest(dom(''));
});

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('the process ends with the run', () => {
  it('exits once the report is written, although a test left a handle open', async () => {
    const run = await runs.openHandle;
    expect(run.timedOut, `still running after its report:\n${run.output}`).toBe(false);
    expect(run.status).toBe(0);
    expect(passed(run, 'tests/port.test.js')).toHaveLength(1);
  });

  it('a test left waiting with nothing to wait on fails the run, by name, instead of a silent exit', async () => {
    const run = await runs.stranded;
    expect(run.timedOut, run.output).toBe(false);
    expect(run.status).toBe(1);
    expect(run.output).toContain('waits on a promise nothing settles');
  });

  it('the same in a pool child: the run fails and names the test', async () => {
    const run = await runs.strandedPooled;
    expect(run.timedOut, run.output).toBe(false);
    expect(run.status).toBe(1);
    expect(run.output).toContain('waits on a promise nothing settles');
  });
});

describe('a DOM file runs on the client environment', () => {
  it('an SFC gets its DOM render, not its server render', async () => {
    const run = await runs.dom;
    expect(failed(run).filter((f) => f.startsWith('tests/sfc'))).toEqual([]);
    expect(passed(run, 'tests/sfc.test.js')).toHaveLength(1);
  });

  it('a Node builtin and a CommonJS package load as Node loads them', async () => {
    const run = await runs.dom;
    expect(passed(run, 'tests/builtin.test.js')).toHaveLength(1);
    expect(passed(run, 'tests/cjs.test.js')).toHaveLength(1);
  });

  it('a stylesheet css.include names lands in the head', async () => {
    const run = await runs.dom;
    expect(failed(run)).toEqual([]);
    expect(passed(run, 'tests/style.test.js')).toHaveLength(1);
  });

  it('control: a stylesheet css.include does not name is blank, as under Vitest', async () => {
    const run = await runs.domNoCss;
    expect(passed(run, 'tests/style.test.js')).toEqual([]);
    expect(passed(run, 'tests/sfc.test.js')).toHaveLength(1);
  });
});

describe('a test file written in Markdown', () => {
  it('runs its js blocks as one module, leaves a text block out, and fails at the Markdown line', async () => {
    const run = await runs.markdown;
    expect(run.outcomes.map((o) => `${o.file} ${o.title} ${o.status}`).sort(), run.output).toEqual([
      'tests/dom.test.md has a document passed',
      'tests/sum.test.md adds passed',
      'tests/sum.test.md fails where the Markdown says failed',
    ]);
    const failure = run.outcomes.find((o) => o.title === 'fails where the Markdown says')?.failure ?? '';
    expect(failure).toContain('sum.test.md:25');
  });
});

describe('values printed as Vitest prints them', () => {
  it('a DOM node prints as its markup, and a value too long prints at half the depth, each as under Vitest', async () => {
    const [vc, vitest] = await Promise.all([runs.printedVcTest, runs.printedVitest]);
    const read = (run: Run) => (existsSync(join(run.root, 'printed.json')) ? (JSON.parse(readFileSync(join(run.root, 'printed.json'), 'utf8')) as Record<string, string>) : {});
    const ours = read(vc);
    expect(Object.keys(ours), vc.output).toHaveLength(16);
    expect(ours, vitest.output).toEqual(read(vitest));
  });

  it('a failure on an element names the element, in a message of a few lines', async () => {
    const run = await runs.printedVcTest;
    const failure = run.outcomes.find((o) => o.title === 'fails on an element')?.failure ?? '';
    expect(failure).toContain('expected <div aria-hidden="true" class="copy"><span>a &lt;b&gt;</span>tail<!--note--><my-widget /></div> to be null');
    expect(failure.length, failure.slice(0, 500)).toBeLessThan(2_000);
  });
});

describe('coverage, measured against Vitest on the same project', () => {
  it('counts every file as Vitest does: one reading import.meta.env, and one a test also reads with ?raw', async () => {
    const [vc, vitest] = await Promise.all([runs.coverageVcTest, runs.coverageVitest]);
    expect(Object.keys(vitest.coverage ?? {}).sort(), vitest.output).toEqual(['src/math.js', 'src/mode.js']);
    expect(vc.coverage, vc.output).toEqual(vitest.coverage);
  });
});

describe('a file ends as its own process would', () => {
  it('a channel and a timer the file before left open reach nothing of the next file', async () => {
    const run = await runs.leftovers;
    expect(failed(run)).toEqual([]);
    expect(passed(run, 'tests/b-arrives.test.js')).toHaveLength(1);
  });

  it('a CommonJS package loads afresh for the next DOM file, its module state with it', async () => {
    const run = await runs.commonjs;
    expect(failed(run)).toEqual([]);
    expect(passed(run, 'tests/b-count.test.js')).toHaveLength(1);
  });
});

describe('module loading on the ssr environment', () => {
  it('server.deps.inline puts the package through Vite, so it sees the project alias', async () => {
    const run = await runs.inlined;
    expect(failed(run)).toEqual([]);
    expect(passed(run, 'tests/inline.test.js')).toHaveLength(1);
  });

  it('control: without server.deps.inline, Node loads the package and the alias is not found', async () => {
    const run = await runs.notInlined;
    expect(passed(run, 'tests/inline.test.js')).toEqual([]);
    expect(run.outcomes.map((o) => o.failure).join('\n')).toContain('@here');
  });
});
