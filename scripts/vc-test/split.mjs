#!/usr/bin/env node
/**
 * Runs each test file of the default project once: vc-test for the files it
 * supports, Vitest for the rest (docs/vc-test.md, "The measured gap").
 *
 *     node scripts/vc-test/split.mjs [--list]
 *
 * This is `npm test`'s default-project half. `vitest.vapor.config.ts` keeps its
 * own run, after this one, exactly as before.
 *
 * A file goes to Vitest when it declares a `jsdom` environment, calls
 * `vi.mock` / `vi.doMock`, tests the Vitest integration itself
 * (`on-vitest.json`), or is named by the measured gap (`vitest-only.json`).
 * `happy-dom` is supported by vc-test, so a file that declares it stays on
 * vc-test unless the measured gap names it. The first two are read from the
 * file, so a new test that needs them needs no manifest edit. A file leaves the
 * split when vc-test covers the cause: delete the pattern here, or the entry
 * from the manifest. `--list` prints the partition and why each file is on
 * Vitest.
 */
import { spawn } from 'node:child_process';
import { glob, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { relative, resolve, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '../..');
// `--list | head` closes the pipe early; that is not an error.
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});
const INCLUDE = 'tests/**/*.test.ts';
// The default project's exclude, from vitest.config.ts. tests/vapor needs its
// own config, and tests/browser needs a Chromium install; npm test runs the
// former after this script and leaves the latter to CI.
const EXCLUDE = ['**/node_modules/**', '**/dist/**', 'tests/vapor/**', 'tests/browser/**'];
// What vc-test does not implement yet (docs/vc-test.md, "Built, and not yet").
const ENVIRONMENT = /@vitest-environment\s+jsdom/;
const MODULE_MOCK = /vi\.(mock|doMock)\s*\(/;

function run(command, args) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: 'inherit' });
    child.on('close', (code) => done(code ?? 1));
  });
}

async function partition() {
  const manifest = JSON.parse(await readFile(resolve(HERE, 'vitest-only.json'), 'utf8'));
  const integration = JSON.parse(await readFile(resolve(HERE, 'on-vitest.json'), 'utf8'));
  const why = new Map();
  for (const file of Object.values(manifest.groups).flat()) why.set(file, 'measured');
  for (const file of integration.files) why.set(file, 'on-vitest');
  const files = [];
  for await (const found of glob(INCLUDE, { cwd: ROOT })) {
    const rel = relative(ROOT, resolve(ROOT, found));
    if (EXCLUDE.some((pattern) => matchesGlob(rel, pattern))) continue;
    files.push(rel);
  }
  files.sort();
  const missing = [...why.keys()].filter((file) => !files.includes(file));
  if (missing.length > 0) {
    throw new Error(`the manifests name ${missing.length} file(s) the default project does not include:\n  ${missing.join('\n  ')}`);
  }
  for (const file of files) {
    if (why.has(file)) continue;
    const source = readFileSync(resolve(ROOT, file), 'utf8');
    if (ENVIRONMENT.test(source)) why.set(file, 'jsdom');
    else if (MODULE_MOCK.test(source)) why.set(file, 'mocks');
  }
  return { vitest: files.filter((file) => why.has(file)), vc: files.filter((file) => !why.has(file)), why };
}

async function main() {
  const { vitest, vc, why } = await partition();
  if (process.argv.includes('--list')) {
    const rows = vitest.map((file) => `  [${why.get(file)}] ${file}`).join('\n');
    process.stdout.write(`vitest (${vitest.length}):\n${rows}\n`);
    process.stdout.write(`vc-test (${vc.length}):\n${vc.map((file) => `  ${file}`).join('\n')}\n`);
    return;
  }
  const counts = {};
  for (const reason of why.values()) counts[reason] = (counts[reason] ?? 0) + 1;
  const split = Object.entries(counts).map(([reason, n]) => `${n} ${reason}`).join(', ');
  process.stdout.write(`vc-test split: ${vitest.length} file(s) on Vitest (${split}), ${vc.length} on vc-test.\n`);
  let code = 0;
  if (vitest.length > 0) code = await run(process.execPath, [resolve(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', ...vitest]);
  if (code === 0 && vc.length > 0) code = await run(process.execPath, [resolve(HERE, 'cli.mjs'), 'run', ...vc]);
  process.exitCode = code;
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
