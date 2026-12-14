/**
 * scripts/gate-receipt.mjs: the note a green gate leaves on its commit, and what CI may skip because of it.
 * Why: CI skips the jobs a receipt covers, so a receipt read for the wrong tree, or a run it does not name, would let CI skip a check nobody ran.
 * Shows: a receipt names the commit's tree; a run on another Node major adds to it and a run on the same major replaces its entry; CI skips check only for a run on .node-version's major, node24 for a Node 24 run, examples and browser for a --full run; a commit with another tree reads as no receipt; a merge whose tree equals the receipt's (an up-to-date pull request) is covered through the branch head's note; nothing is written in CI.
 * See: scripts/gate.mjs, .github/workflows/ci.yml, log 36.F60.12
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MODULE = resolve('scripts/gate-receipt.mjs');
let dir: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Runs `code` (an ES module body with the receipt module imported as `r`) in the scratch repository. */
function inRepo(code: string, env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, ['--input-type=module', '-e', `import * as r from ${JSON.stringify(MODULE)};\n${code}`], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_ACTIONS: '', ...env },
  }).trim();
}

const coverage = (noteOn = 'HEAD') => JSON.parse(inRepo(`console.log(JSON.stringify(r.coverage(${JSON.stringify(noteOn)})));`));
const seed = (runs: object[]) => git('notes', '--ref=gate', 'add', '-f', '-m', JSON.stringify({ tree: git('rev-parse', 'HEAD^{tree}'), runs }), 'HEAD');
const run = (node: string, full: boolean) => ({ node, platform: 'test', full, at: 'now', steps: [] });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vc-receipt-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'gate@example.invalid');
  git('config', 'user.name', 'gate test');
  writeFileSync(join(dir, '.node-version'), '26.13.0\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the gate receipt', () => {
  it('names the tree, and a run on another Node major adds to it while the same major replaces', () => {
    seed([run('v99.0.0', false), run(process.version, false)]);
    inRepo("r.writeReceipt({ full: false, steps: ['ok    1  typecheck'] });");
    const note = JSON.parse(git('notes', '--ref=gate', 'show', 'HEAD'));
    expect(note.tree).toBe(git('rev-parse', 'HEAD^{tree}'));
    expect(note.runs.map((x: { node: string }) => x.node)).toEqual(['v99.0.0', process.version]);
    expect(note.runs[1].steps).toEqual(['ok    1  typecheck']);
  });

  it('lets CI skip exactly what it covers', () => {
    expect(coverage()).toMatchObject({ gate: false, node24: false, examples: false, browser: false });
    seed([run('v24.22.3', false)]);
    expect(coverage()).toMatchObject({ gate: false, node24: true, examples: false, browser: false });
    seed([run('v24.22.3', false), run('v26.13.1', true)]);
    expect(coverage()).toMatchObject({ gate: true, node24: true, examples: true, browser: true });
  });

  it('reads as no receipt for a commit with another tree', () => {
    seed([run('v26.13.1', true)]);
    writeFileSync(join(dir, 'b.txt'), 'changed');
    git('add', '.');
    git('commit', '-q', '-m', 'two');
    expect(coverage()).toMatchObject({ gate: false, examples: false });
    expect(coverage().reason).toMatch(/no receipt on HEAD/);
    // The old commit's note, read for the new tree, names another tree.
    expect(coverage(git('rev-parse', 'HEAD~1')).reason).toMatch(/names tree .* this is /);
  });

  it("covers a merge with the receipt's tree through the branch head's note (an up-to-date pull request)", () => {
    seed([run('v26.13.1', false)]);
    const head = git('rev-parse', 'HEAD');
    git('commit', '-q', '--allow-empty', '-m', 'merge with the same tree');
    expect(coverage(head)).toMatchObject({ gate: true });
  });

  it('writes nothing in CI', () => {
    expect(inRepo("console.log(r.writeReceipt({ full: true, steps: [] }));", { GITHUB_ACTIONS: 'true' })).toBe('not written in CI');
    expect(() => git('notes', '--ref=gate', 'show', 'HEAD')).toThrow();
  });
});
