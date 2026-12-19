// Cross-repo conformance: vc-test as a Crucible JavaScript worker, end to end.
//
//   node scripts/vc-test/crucible-conformance.mjs <path/to/cargo-crucible>
//
// Creates a small project in the OS temp dir, declares vc-test as its `js`
// runner in crucible.toml, and runs the real cargo-crucible binary with
// `--coverage` and `--related`. The protocol itself is specified by Crucible's
// crates/js/PROTOCOL.md; this checks the two repositories together: events,
// outcomes, selection, coverage artifacts and exit codes.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const runner = join(here, 'cli.mjs');
const crucible = resolve(process.argv[2] ?? process.env.CRUCIBLE_BIN ?? '../crucible/target/debug/cargo-crucible');
if (!existsSync(crucible)) {
  console.error(`crucible-conformance: cargo-crucible not found at ${crucible}; pass its path or set CRUCIBLE_BIN`);
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), 'vc-test-crucible-conformance-'));
const write = (name, text) => {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const fail = (message, result) => {
  console.error(`crucible-conformance: ${message}`);
  if (result) {
    console.error(`exit: ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  process.exit(1);
};

try {
  write('package.json', '{"name":"vc-test-crucible-conformance","private":true,"type":"module"}\n');
  write(
    'crucible.toml',
    `[php]\nsource = ["src"]\n\n[js]\nrunner = "vc-test"\n\n[js.runners.vc-test]\nscript = ${JSON.stringify(runner)}\n\n[scan]\njs = ["**/*.test.*", "**/*.spec.*"]\n`,
  );
  write('src/add.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
  write(
    'tests/add.test.mjs',
    "import { expect, it } from 'vitest';\nimport { add } from '../src/add.mjs';\nit('adds', () => { expect(add(2, 3)).toBe(5); });\n",
  );
  write(
    'tests/other.test.mjs',
    "import { expect, it } from 'vitest';\nit('is one', () => { expect(1).toBe(1); });\n",
  );
  write(
    'tests/md.crucible.md',
    "---\ncrucible:\n  js_runner: vc-test\n---\n\n# Markdown cell\n\n```js\nimport { expect, it } from 'vitest';\nit('runs a markdown cell', () => { expect(2 + 2).toBe(4); });\n```\n",
  );

  const events = join(root, 'coverage-events.jsonl');
  const covered = spawnSync(crucible, ['--root', root, '--only', 'js', '--coverage', '--events', events], { encoding: 'utf8' });
  if (covered.status !== 0) fail('the covered run did not exit 0', covered);
  for (const expected of ['3 tests in 3 files', '3 pass']) {
    if (!covered.stdout.includes(expected)) fail(`coverage run output lacks ${JSON.stringify(expected)}`, covered);
  }
  if (!/total\s+100\.00%/.test(covered.stdout)) fail('coverage run output lacks a 100.00% total', covered);
  const coverage = JSON.parse(readFileSync(join(root, '.crucible.cache/coverage-lines.json'), 'utf8'));
  if (!coverage.tests?.['tests/add.test.mjs::adds']?.['src/add.mjs']) {
    fail('coverage-lines.json has no lines for tests/add.test.mjs::adds in src/add.mjs');
  }
  const frames = readFileSync(events, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const ids = frames.filter((frame) => frame.event === 'test:finish').map((frame) => frame.id);
  const markdownId = 'tests/md.crucible.md::runs a markdown cell';
  if (
    ids.length !== 3 ||
    !ids.includes('tests/add.test.mjs::adds') ||
    !ids.includes('tests/other.test.mjs::is one') ||
    !ids.includes(markdownId)
  ) {
    fail(`events carry unexpected test ids: ${JSON.stringify(ids)}`);
  }

  const selectedEvents = join(root, 'related-events.jsonl');
  const related = spawnSync(crucible, ['--root', root, '--only', 'js', '--related', 'src/add.mjs', '--events', selectedEvents], { encoding: 'utf8' });
  if (related.status !== 0) fail('the related run did not exit 0', related);
  for (const expected of ['the JavaScript side runs the 1 of 3 test files that reach 1 changed modules', '1 tests in 1 files']) {
    if (!related.stdout.includes(expected)) fail(`related run output lacks ${JSON.stringify(expected)}`, related);
  }
  const selectedIds = readFileSync(selectedEvents, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((frame) => frame.event === 'test:finish')
    .map((frame) => frame.id);
  if (selectedIds.length !== 1 || selectedIds[0] !== 'tests/add.test.mjs::adds') {
    fail(`related selection ran unexpected tests: ${JSON.stringify(selectedIds)}`);
  }

  console.log('crucible-conformance: vc-test worker passed events, outcomes, markdown cells, related selection and coverage');
} finally {
  rmSync(root, { recursive: true, force: true });
}
