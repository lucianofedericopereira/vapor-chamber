#!/usr/bin/env node
/**
 * Runs Vitest and vc-test on the same files and compares the status of every
 * test, by file and full name (docs/vc-test.md).
 *
 *     node scripts/vc-test/compare.mjs [-c config] [files...]
 *     node scripts/vc-test/compare.mjs related <changed files...>
 *
 * Red when a test passes under one runner and fails under the other, when a
 * test exists under one runner only, or when the two exit differently,
 * unless scripts/vc-test/divergences.json lists that exact difference as
 * deliberate. A listed divergence that no longer happens is red too, so the
 * list cannot outlive what it describes.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '../..');

function run(command, args) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code) => done({ code, stderr }));
  });
}

async function statuses(file, onVitest) {
  const report = JSON.parse(await readFile(file, 'utf8'));
  const map = new Map();
  for (const f of report.testResults) {
    const rel = relative(ROOT, f.name);
    // Files that run on Vitest only are not compared.
    if (onVitest.has(rel)) continue;
    // A file that failed with no test inside it (a crash, a failed beforeAll) is one entry.
    if (f.status === 'failed' && !f.assertionResults.some((t) => t.status === 'failed')) map.set(`${rel} :: <file>`, 'failed');
    for (const t of f.assertionResults) map.set(`${rel} :: ${t.fullName}`, t.status);
  }
  return map;
}

async function main() {
  // `compare.mjs related <files>` compares the two runners' related selections too.
  const argv = process.argv.slice(2);
  const command = argv[0] === 'related' ? 'related' : 'run';
  const args = command === 'related' ? [...argv.slice(1), '--run'] : argv;
  const dir = await mkdtemp(join(tmpdir(), 'vc-test-compare-'));
  const vitestOut = join(dir, 'vitest.json');
  const vcOut = join(dir, 'vc-test.json');
  try {
    const [vitest, vc] = [
      await run(join(ROOT, 'node_modules/.bin/vitest'), [command, ...args, '--reporter=json', `--outputFile=${vitestOut}`]),
      await run(process.execPath, [join(HERE, 'cli.mjs'), command, ...args, '--reporter=json', `--outputFile=${vcOut}`]),
    ];
    const onVitest = new Set(JSON.parse(await readFile(join(HERE, 'on-vitest.json'), 'utf8')).files);
    let a;
    let b;
    try {
      a = await statuses(vitestOut, onVitest);
    } catch {
      process.stderr.write(`Vitest wrote no report (exit ${vitest.code}).\n${vitest.stderr}\n`);
      process.exitCode = 1;
      return;
    }
    try {
      b = await statuses(vcOut, onVitest);
    } catch {
      process.stderr.write(`vc-test wrote no report (exit ${vc.code}).\n${vc.stderr}\n`);
      process.exitCode = 1;
      return;
    }
    const divergences = JSON.parse(await readFile(join(HERE, 'divergences.json'), 'utf8'));
    const seen = new Set();
    const problems = [];
    let agree = 0;
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const x = a.get(key) ?? 'absent';
      const y = b.get(key) ?? 'absent';
      if (x === y) {
        agree++;
        continue;
      }
      const listed = divergences[key];
      if (listed && listed.vitest === x && listed['vc-test'] === y) {
        seen.add(key);
        continue;
      }
      problems.push(`${key}\n    vitest: ${x}, vc-test: ${y}`);
    }
    for (const key of Object.keys(divergences)) {
      const inScope = [...a.keys(), ...b.keys()].some((k) => k.split(' :: ')[0] === key.split(' :: ')[0]);
      if (inScope && !seen.has(key)) problems.push(`${key}\n    listed in divergences.json, but the runners no longer differ as listed`);
    }
    const exitDiffers = (vitest.code === 0) !== (vc.code === 0);
    const lines = [`${agree} tests agree, ${seen.size} listed divergences hold, ${problems.length} problems.`, `Exit codes: vitest ${vitest.code}, vc-test ${vc.code}.`];
    if (exitDiffers) lines.push('The runners exit differently.');
    for (const p of problems) lines.push(`  ${p}`);
    process.stdout.write(`${lines.join('\n')}\n`);
    process.exitCode = problems.length > 0 || exitDiffers ? 1 : 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  process.stderr.write(`${e?.stack ?? e}\n`);
  process.exitCode = 1;
});
