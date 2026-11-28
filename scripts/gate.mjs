#!/usr/bin/env node
/**
 * One gate, in the house order, so that a skipped step is a deleted line in a
 * script rather than something somebody forgot.
 *
 *   node scripts/gate.mjs
 *   npm run gate
 *
 * WHY IT EXISTS. The rule "run `npm run docs` after every src-touching commit,
 * comment-only included" failed three times, and each time the miss was
 * invisible until someone read for it. The same is true of `size:doc` and of
 * `docs:stamp`. A chain that runs them all, in one command, turns a forgotten
 * step into a red line with a name on it.
 *
 * FOUR PROPERTIES IT HAS TO HAVE, each one because its absence is how a gate
 * quietly stops being a gate:
 *
 * 1. DRIFT FAILS. `npm run docs` and `npm run size:doc` REGENERATE files. A gate
 *    that merely runs them repairs the drift and reports green, which is worse
 *    than not running them - it launders the defect. So both are followed by
 *    `git diff --exit-code`, and the chain ends by asserting a clean tree
 *    (`git status --porcelain` empty, untracked included) rather than printing a
 *    status for a person to read.
 *
 * 2. THE STAMP CHECK IS UNCONDITIONAL. There is no flag that accepts a list of
 *    stale markers: a countdown that outlives its purpose becomes a setting.
 *
 *    ONE RED IS EXPECTED AND IS NOT A DEFECT: `npm run bench` writes host-specific
 *    ratios into the gitignored `docs/metrics.json`, and `stamp-docs` then reports
 *    every `vc:bench*` marker as stale. Those are never stamped from this tree
 *    (they belong to a clean committed tree, from `npm run bench:bands`).
 *    Drop the `bench` section from that local file and the check is green again;
 *    do not stamp them, and do not add an exception for them here.
 *
 * 3. FAIL FAST, ONE LINE PER STEP. Each step prints its name and its result, the
 *    chain stops at the first failure, and the last line names the step. Under
 *    `git rebase --exec 'npm run gate'` that identifies the commit AND the step.
 *    Coverage prints its four numbers; size prints headroom per variant; the test
 *    steps print their counts. A step that prints only "ok" cannot be read later.
 *
 * 4. EVERY STEP WAS SEEDED WITH A FAILURE BEFORE THE GATE WAS TRUSTED. The same
 *    rule the fixtures follow: an assertion nobody has watched fail is not known
 *    to work. The seeds used are listed in the commit message that adds this file.
 *
 * WHERE IT IS MEANT TO RUN: on a COMMITTED tree - before a commit lands, on the
 * commit after it, or under `git rebase --exec`. The last step asserts a clean
 * tree, so running it with work in progress ends red at `clean tree` by design;
 * the eleven steps before it still report.
 *
 * NOT IN THE CHAIN, deliberately: `npm run bench` (its ratios are host state and
 * would make the gate non-deterministic, and its markers are never stamped here)
 * and `ab:vue` (needs a second Vue installed). `--full` adds the two steps CI
 * otherwise runs in jobs of their own: `check:example` (the example builds, with
 * their workspaces installed) and `test:browser` in both builds (needs a
 * Chromium install, `npx playwright install chromium`).
 *
 * THE RECEIPT. CI runs this same gate (.github/workflows/ci.yml), so green here
 * and green there are one definition. A green run also writes a receipt: a git
 * note on HEAD (`refs/notes/gate`) holding the commit's TREE hash and what ran -
 * Node version, platform, `--full` or not. Pushed with `npm run push:gated`, it
 * lets CI skip the jobs this run already covered for that exact tree, and only
 * those (scripts/gate-receipt.mjs). A changed tree - an amend, a rebase, a merge
 * onto a moved base - has no receipt and runs in full. Run the gate under Node 24
 * as well (`.node-version` is 26) and the receipt covers CI's Node 24 job too.
 *
 * EVERY STEP HAS A TIME LIMIT (STEP_TIMEOUT_MS). A coverage run once hung at 0%
 * CPU for 26 minutes; a hung step now fails by name instead of holding the run.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { coverage, writeReceipt } from './gate-receipt.mjs';

const t0 = Date.now();
let stepIndex = 0;
const FULL = process.argv.includes('--full');
const STEP_TIMEOUT_MS = 15 * 60_000;
const lines = [];

/**
 * OPEN FILES. macOS starts a process from the GUI with a soft limit of 256 open files
 * (`launchctl limit maxfiles`). Under it the suite's parallel workers fail at random -
 * a worker whose DOM environment could not load reports `document is not defined` -
 * or wait at 0% CPU (log 36.F60.14). Every step therefore runs with the soft limit
 * raised to the hard limit, at most 65536, which needs no privilege. Windows has no
 * such limit to raise.
 */
const RAISE_FILES =
  'h=$(ulimit -Hn); if [ "$h" = unlimited ] || [ "$h" -gt 65536 ]; then h=65536; fi; ' +
  '[ "$(ulimit -n)" -lt "$h" ] && ulimit -n "$h" 2>/dev/null; exec "$@"';
const softFiles = process.platform === 'win32' ? null : Number(spawnSync('/bin/sh', ['-c', 'ulimit -n'], { encoding: 'utf8' }).stdout.trim());
if (softFiles !== null && softFiles < 4096) {
  console.log(`open-file limit here is ${softFiles}; each step runs with it raised (see RAISE_FILES)`);
}

function run(cmd0, args0, { capture = false, env } = {}) {
  const [cmd, args] = process.platform === 'win32' ? [cmd0, args0] : ['/bin/sh', ['-c', RAISE_FILES, 'sh', cmd0, ...args0]];
  const r = spawnSync(cmd, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    shell: false,
    timeout: STEP_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (r.error?.code === 'ETIMEDOUT') r.stderr = `${r.stderr ?? ''}\n${cmd} ${args.join(' ')} ran past ${STEP_TIMEOUT_MS / 60_000} minutes and was stopped`;
  return r;
}

function fail(step, detail) {
  console.error('');
  console.error(`GATE FAILED at step ${stepIndex}: ${step}`);
  if (detail) console.error(detail);
  console.error(`(${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  process.exit(1);
}

function ok(step, detail) {
  const line = `ok   ${String(stepIndex).padStart(2)}  ${step.padEnd(14)} ${detail}`;
  lines.push(line);
  console.log(line);
}

/** Runs one step: prints its heading, then one result line, or fails the chain. */
function step(name, fn) {
  stepIndex += 1;
  console.log(`\n==> ${stepIndex}. ${name}`);
  fn(name);
}

// --- the steps, in the house order ------------------------------------------

step('typecheck', (name) => {
  const r = run('npm', ['run', '--silent', 'typecheck'], { capture: true });
  if (r.status !== 0) fail(name, (r.stdout || '') + (r.stderr || ''));
  ok(name, 'tsc, typecheck project and example patterns: clean');
});

step('build', (name) => {
  const r = run('npm', ['run', '--silent', 'build'], { capture: true });
  if (r.status !== 0) fail(name, (r.stdout || '') + (r.stderr || ''));
  ok(name, 'types and dist emitted');
});

/** Vitest prints "Tests  N passed | M skipped"; report it rather than "ok". */
function testCounts(raw) {
  // A terminal that sets FORCE_COLOR makes Vitest colour its summary, and a colour code before
  // "Tests" defeated the anchored pattern: the step printed "?" for counts that were there.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the colour codes are the control characters
  const out = raw.replace(/\x1b\[[0-9;]*m/g, '');
  // Anchored: a TEST NAME containing the word "Tests" matched an unanchored
  // pattern on the first run and the step reported a test title as its count.
  const tests = /^\s*Tests\s+(.+)$/m.exec(out);
  const files = /^\s*Test Files\s+(.+)$/m.exec(out);
  const one = (m) => (m ? m[1].replace(/\s+/g, ' ').trim() : '?');
  return `${one(tests)} (files: ${one(files)})`;
}

step('test:run', (name) => {
  const r = run('npx', ['vitest', 'run'], { capture: true });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status !== 0) fail(name, out.slice(-4000));
  ok(name, testCounts(out));
});

step('test:vapor', (name) => {
  const r = run('npx', ['vitest', 'run', '-c', 'vitest.vapor.config.ts'], { capture: true });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status !== 0) fail(name, out.slice(-4000));
  ok(name, testCounts(out));
});

step('size:check', (name) => {
  const r = run('node', ['scripts/check-size.mjs'], { capture: true });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status !== 0) fail(name, out);
  // Print the per-variant lines of check-size's output rather than a bare pass:
  // a budget met exactly and a budget met with 200 B to spare are different facts.
  const rows = out
    .split('\n')
    .filter((l) => /\.iife\.min\.js|\.iife\.min\.js/.test(l) || /iife/.test(l))
    .map((l) => l.trim().replace(/\s{2,}/g, ' '))
    .filter(Boolean);
  ok(name, 'all variants under budget');
  for (const row of rows) console.log(`        ${row}`);
});

/**
 * `lint:check` chains with `&&` and `stamp-docs --check` sits sixth of seven, so a
 * stamp failure hides `check-ascii` behind it. The gate runs the pieces itself
 * so every one of them reports, and gives the stamp check its own step.
 */
step('lint', (name) => {
  const pieces = [
    ['biome', ['check', 'src', 'tests', 'scripts', 'bin', 'examples'], 'npx'],
    ['scripts/check-env-guards.mjs', [], 'node'],
    // The gate enumerates the pieces by hand, so a check wired into the npm
    // script is invisible to `npm run gate` until someone copies it across.
    ['scripts/check-console-shape.mjs', [], 'node'],
    ['scripts/check-line-citations.mjs', [], 'node'],
    ['scripts/check-doc-claims.mjs', [], 'node'],
    ['scripts/check-ascii.mjs', [], 'node'],
  ];
  const failures = [];
  for (const [bin, args, runner] of pieces) {
    const r = run(runner, [bin, ...args], { capture: true });
    const label = bin.replace('scripts/', '').replace('.mjs', '');
    if (r.status !== 0) failures.push(`${label}:\n${(r.stdout || '') + (r.stderr || '')}`);
  }
  if (failures.length > 0) fail(name, failures.join('\n'));
  // Derived from the list, not retyped, so the line cannot drift from it.
  ok(name, pieces.map(([bin]) => bin.replace('scripts/check-', '').replace('.mjs', '')).join(', '));
});

step('coverage', (name) => {
  // The same run as `npm run test:coverage`: tests/under-coverage.ts reads
  // Vitest's own coverage flag, so under either the A/B files run their
  // equivalence checks and skip only their timing loops.
  const r = run('npx', ['vitest', 'run', '--coverage'], { capture: true });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status !== 0) fail(name, out.slice(-4000));
  const summaryPath = 'coverage/coverage-summary.json';
  if (!existsSync(summaryPath)) fail(name, `no ${summaryPath} after a coverage run`);
  const total = JSON.parse(readFileSync(summaryPath, 'utf8')).total;
  const axes = ['statements', 'branches', 'functions', 'lines'];
  const read = axes.map((a) => `${a} ${total[a].pct} (${total[a].covered}/${total[a].total})`);
  const below = axes.filter((a) => total[a].pct !== 100);
  // The vitest thresholds sit at 98 so a real regression can be seen before it is
  // enforced; the house requirement is 100 on all four, so the gate asserts that.
  if (below.length > 0) fail(name, `below 100: ${below.join(', ')}\n  ${read.join('\n  ')}`);
  ok(name, `100 x4 - ${read.join(', ')}`);
});

step('stamp check', (name) => {
  const r = run('node', ['scripts/stamp-docs.mjs', '--check'], { capture: true });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status === 0) {
    ok(name, 'all markers current');
    return;
  }
  // Stale is stale. The one expected case - `npm run bench` filling the gitignored
  // metrics file with host ratios - is fixed by dropping that file's `bench`
  // section, never by stamping it and never by an exception here (see the header).
  const stale = [...out.matchAll(/^\s*(\S+): vc:(\w+) /gm)];
  const hint =
    stale.length > 0 && stale.every((m) => m[2].startsWith('bench'))
      ? '\nAll of these are vc:bench* - local `npm run bench` output. Drop the `bench` section from docs/metrics.json; do not stamp them.'
      : '';
  fail(name, out + hint);
});

step('docs', (name) => {
  const r = run('npm', ['run', '--silent', 'docs'], { capture: true });
  if (r.status !== 0) fail(name, (r.stdout || '') + (r.stderr || ''));
  // Scoped to what this step regenerates. An unscoped `git diff` here blamed the
  // docs for an unrelated edit sitting in the tree - a gate that names the wrong
  // step is worse than one that does not fire. Everything else is the last step's.
  // contract/ holds the Pact files generated from scripts/contract-cases.mjs,
  // php/src/Contract/Fixture the fixture action's generated class.
  const d = run('git', ['diff', '--exit-code', '--stat', '--', 'docs/api', 'docs/errors.md', 'contract', 'php/src/Contract/Fixture'], { capture: true });
  if (d.status !== 0) {
    fail(name, `docs/api, docs/errors.md, contract/ or the contract fixture regenerated with a diff - it was stale:\n${d.stdout || ''}`);
  }
  ok(name, 'docs/api, docs/errors.md, contract/ and the contract fixture regenerated, no diff');
});

step('size:doc', (name) => {
  const r = run('npm', ['run', '--silent', 'size:doc'], { capture: true });
  if (r.status !== 0) fail(name, (r.stdout || '') + (r.stderr || ''));
  const d = run('git', ['diff', '--exit-code', '--stat', '--', 'docs/BUNDLE-SIZES.md'], {
    capture: true,
  });
  if (d.status !== 0) {
    fail(name, `docs/BUNDLE-SIZES.md regenerated with a diff - it was stale:\n${d.stdout || ''}`);
  }
  ok(name, 'docs/BUNDLE-SIZES.md regenerated, no diff');
});

step('coverage doc', (name) => {
  // docs/COVERAGE.md from the coverage run above, diffed like BUNDLE-SIZES.md:
  // it used to be regenerated and committed by a CI bot on every push to main.
  const r = run('node', ['scripts/measure-coverage.mjs', '--md'], { capture: true });
  if (r.status !== 0) fail(name, (r.stdout || '') + (r.stderr || ''));
  writeFileSync('docs/COVERAGE.md', r.stdout);
  const d = run('git', ['diff', '--exit-code', '--stat', '--', 'docs/COVERAGE.md'], { capture: true });
  if (d.status !== 0) fail(name, `docs/COVERAGE.md regenerated with a diff - it was stale:\n${d.stdout || ''}`);
  ok(name, 'docs/COVERAGE.md regenerated, no diff');
});

if (FULL) {
  step('examples', (name) => {
    const r = run('npm', ['run', '--silent', 'check:example'], { capture: true });
    const out = (r.stdout || '') + (r.stderr || '');
    if (r.status !== 0) fail(name, out.slice(-4000));
    ok(name, 'the three examples build; the SFC checks and the directive check pass');
  });

  step('browser', (name) => {
    const counts = [];
    for (const mode of ['production', 'development']) {
      const r = run('npx', ['vitest', 'run', '-c', 'vitest.browser.config.ts'], { capture: true, env: mode === 'development' ? { VC_MODE: 'development' } : {} });
      const out = (r.stdout || '') + (r.stderr || '');
      if (r.status !== 0) fail(name, `${mode} build:\n${out.slice(-4000)}`);
      counts.push(`${mode} ${testCounts(out)}`);
    }
    ok(name, `Chromium, ${counts.join('; ')}`);
  });
}

step('clean tree', (name) => {
  const r = run('git', ['status', '--porcelain'], { capture: true });
  const dirty = (r.stdout || '').trim();
  if (dirty !== '') {
    fail(name, `the tree is not clean (untracked files included):\n${dirty}`);
  }
  ok(name, 'nothing modified, nothing untracked');
});

console.log(`\nGATE GREEN - ${stepIndex} steps, ${((Date.now() - t0) / 1000).toFixed(0)}s`);

// The receipt: this exact tree passed these steps on this Node. Local only until
// `npm run push:gated` pushes refs/notes/gate with the branch.
const receipt = writeReceipt({ full: FULL, steps: lines });
console.log(`receipt: ${receipt}`);
if (process.env.GITHUB_ACTIONS !== 'true') {
  const c = coverage();
  const jobs = ['check', 'node24', 'examples', 'browser'].filter((_, i) => c[['gate', 'node24', 'examples', 'browser'][i]]);
  console.log(`CI skips for this tree: ${jobs.join(', ') || 'nothing'}${c.gate ? '' : ' (run the gate on .node-version\'s Node as well to cover check)'}`);
}
