/**
 * generate-api-docs - the API reference, written from the compiler rather than
 * by hand, as Markdown committed into the repo.
 *
 * WHY THIS EXISTS AT ALL, given typedoc did the job: typedoc cannot run on
 * TypeScript 7. The Go port drops the JS compiler API (on 7.0 `typescript`'s
 * exports map was `lib/version.cjs` plus `unstable/*`; 7.1 exports a new API,
 * `./sync`, `./async`, `./ast`), and typedoc crashed on 7.0 during module
 * evaluation reading `SyntaxKind` off an undefined import.
 *
 * WHY WITHOUT A CHECKER API: this generator first ran on TypeScript 6's compiler
 * API, which TypeScript 7 does not ship either. It now reads two things TypeScript 7
 * does produce: the declaration files `tsc` emits (into a temporary directory, so
 * an inferred type is TypeScript's own text) and the source's syntax (rolldown's
 * parser). scripts/api-docs/ holds the parts: graph.mjs (what each entry exports),
 * jsdoc.mjs (doc comments, a port of TypeScript's JSDoc parser), print.mjs and
 * types.mjs (signatures printed as TypeScript 6's `typeToString` printed them).
 * Each was measured against TypeScript 6's output before it replaced it (log
 * 36.F60.9); each throws on a construct it does not model rather than guess.
 *
 * WHY MARKDOWN, which is the reason this needs no dependency of its own: JSDoc
 * bodies are already Markdown, a fenced block gets highlighting for free, and the
 * output is committed, so an added or changed export shows up in the diff.
 *
 * THE ENTRY POINTS ARE DERIVED, NOT LISTED, from `package.json` "exports": the
 * reference covers exactly the public surface. The `iife` entries are skipped on
 * purpose - they install a global rather than export a module, and their surface
 * is the variant contract in docs/, not this.
 *
 * Run: node scripts/generate-api-docs.mjs         write docs/api/
 *      node scripts/generate-api-docs.mjs --list  entry points, no write
 *
 * `npm run gate`, locally and in CI, runs `npm run docs` and fails on any diff in
 * docs/api, as it does for the other generators' output.
 */
import { generate } from './api-docs/generate.mjs';

const OUT_DIR = 'docs/api';

if (process.argv.includes('--list')) {
  const { entryPoints } = generate({});
  for (const entry of entryPoints) console.log(`${entry.specifier.padEnd(34)} ${entry.file}`);
  process.exit(0);
}

const { entryPoints, total } = generate({ outDir: OUT_DIR });
console.log(`api-docs: ${entryPoints.length} entry points, ${total} exports -> ${OUT_DIR}/`);
