#!/usr/bin/env node
/**
 * gate-receipt - what a green `npm run gate` ran, attached to the commit it ran on, so CI does not pay to
 * run it again.
 *
 * A receipt is a git note on the commit (`refs/notes/gate`), JSON:
 *
 *     { "tree": "<the commit's tree hash>", "runs": [{ "node": "v26.13.0", "platform": "darwin-arm64",
 *       "full": true, "at": "...", "steps": ["ok    1  typecheck ...", ...] }] }
 *
 * It is bound to the TREE, the exact content checked, not only to the commit: a receipt read for a tree it
 * was not written for is no receipt. Each green gate run adds or replaces its own entry (one per Node major
 * and mode), so a run under Node 24 adds to a run under Node 26.
 *
 * WHAT CI TAKES FROM IT (.github/workflows/ci.yml, the `receipt` job): the `check` job is skipped when a
 * run on `.node-version`'s major is there, `node24` when a Node 24 run is there, `examples` and `browser`
 * when a `--full` run is there. Nothing is skipped for a pull request from a fork, and nothing that the
 * receipt does not name. For a pull request, CI tests the merge of the branch into its base; the receipt is
 * read from the branch's head commit and must name the merge's tree, which it does exactly when the branch
 * is up to date with the base.
 *
 * TRUST, stated: a receipt is a claim made by whoever pushed it, with the same standing as the commit it is
 * on. Anyone who can push a receipt can push the code it vouches for. It saves runner time for the people
 * who run the gate; it is not a security boundary, and the gate's own checks are not weakened by it.
 *
 *   node scripts/gate-receipt.mjs                      show HEAD's receipt and what CI would skip
 *   node scripts/gate-receipt.mjs --github [--note-on <sha>]
 *                                                      CI: write the skip decisions to $GITHUB_OUTPUT
 *   npm run push:gated                                 push the branch and refs/notes/gate together
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REF = 'gate';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** The receipt JSON on `commit`, read from the notes ref without needing the commit object itself. */
export function readReceipt(commit) {
  let list;
  try {
    list = git('notes', `--ref=${REF}`, 'list');
  } catch {
    return null;
  }
  let full = commit;
  try {
    full = git('rev-parse', '--verify', '--quiet', `${commit}^{commit}`) || commit;
  } catch {
    // A pull request's head commit is not in a shallow checkout of its merge; its full hash is given.
  }
  const line = list.split('\n').find((l) => l.split(' ')[1] === full || l.split(' ')[1] === commit);
  if (!line) return null;
  try {
    return JSON.parse(git('cat-file', '-p', line.split(' ')[0]));
  } catch {
    return null;
  }
}

/** Records this green run on HEAD; returns a one-line summary. Not in CI: a CI run has nothing to save. */
export function writeReceipt({ full, steps }) {
  if (process.env.GITHUB_ACTIONS === 'true') return 'not written in CI';
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const old = readReceipt(head);
  const runs = old?.tree === tree ? old.runs : [];
  const major = process.version.split('.')[0];
  const run = { node: process.version, platform: `${process.platform}-${process.arch}`, full, at: new Date().toISOString(), steps };
  const kept = runs.filter((r) => !(r.node.split('.')[0] === major && r.full === full));
  const receipt = { tree, runs: [...kept, run] };
  git('notes', `--ref=${REF}`, 'add', '-f', '-m', JSON.stringify(receipt), head);
  return `refs/notes/${REF} on ${head.slice(0, 7)}: ${receipt.runs.map((r) => `${r.node}${r.full ? ' --full' : ''}`).join(', ')} (push it with \`npm run push:gated\`)`;
}

/** What a receipt on `noteOn` lets CI skip for the tree at HEAD. */
export function coverage(noteOn = 'HEAD') {
  const tree = git('rev-parse', 'HEAD^{tree}');
  const receipt = readReceipt(noteOn);
  const none = { gate: false, node24: false, examples: false, browser: false, reason: '' };
  if (!receipt) return { ...none, reason: `no receipt on ${noteOn}` };
  if (receipt.tree !== tree) return { ...none, reason: `the receipt names tree ${receipt.tree.slice(0, 7)}, this is ${tree.slice(0, 7)}` };
  const pinned = readFileSync('.node-version', 'utf8').trim().split('.')[0];
  const has = (major) => receipt.runs.some((r) => r.node.replace(/^v/, '').split('.')[0] === major);
  const full = receipt.runs.some((r) => r.full);
  return { gate: has(pinned), node24: has('24'), examples: full, browser: full, reason: `receipt for tree ${tree.slice(0, 7)}: ${receipt.runs.map((r) => `${r.node} on ${r.platform}${r.full ? ' --full' : ''} at ${r.at}`).join('; ')}` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const at = process.argv.indexOf('--note-on');
  const noteOn = at > 0 ? process.argv[at + 1] : 'HEAD';
  const c = coverage(noteOn);
  if (process.argv.includes('--github')) {
    const out = process.env.GITHUB_OUTPUT;
    for (const key of ['gate', 'node24', 'examples', 'browser']) if (out) appendFileSync(out, `${key}=${c[key]}\n`);
    console.log(`::notice title=gate receipt::${c.reason}. Skipped by it: ${['gate', 'node24', 'examples', 'browser'].filter((k) => c[k]).join(', ') || 'nothing'}.`);
  } else {
    console.log(c.reason);
    console.log(`CI would skip: ${['gate', 'node24', 'examples', 'browser'].filter((k) => c[k]).join(', ') || 'nothing'}`);
  }
}
