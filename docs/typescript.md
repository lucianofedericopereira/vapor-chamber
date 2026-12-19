# TypeScript in this repository

One TypeScript is installed: TypeScript 7, the native compiler. It runs every `tsc`: the
build's declaration files, `npm run typecheck`, `npm run dev`, and the four tools that once read
TypeScript 6's compiler API, which now ask TypeScript 7's `tsc` or read syntax instead (below).
TypeScript 6 left the repository on 2026-11-27 (log 36.F60.11). The first split, TypeScript 7
for `tsc` and 6 for the API, is in [decisions.md](./decisions.md) (2026-11-13), its measurements
in the log (36.F58).

| Package name | Version | Used by |
|---|---|---|
| `typescript7` (`npm:typescript@^<!-- vc:tsVersion -->7.1.2<!-- /vc:tsVersion -->`) | <!-- vc:tsVersion -->7.1.2<!-- /vc:tsVersion --> | `build`, `build:types`, `dev`, `typecheck`, by path: `node node_modules/typescript7/bin/tsc`; the API reference, the SFC check and the type rules, by `import.meta.resolve('typescript7/package.json')` |

No package is named `typescript`. A tool that loads TypeScript as a library (`require('typescript')`)
expects the JavaScript compiler API that TypeScript 7 does not have; with no such package installed it
fails at once, naming the package, rather than loading TypeScript 7's version string and failing
somewhere stranger. Vue lists `typescript` as an optional peer and runs without it. One case to know:
`@vitejs/plugin-vue` loads `typescript` to resolve an imported type in `defineProps<...>()`; the
examples declare no props, and their SFC check stops on a compiler macro.

## What TypeScript 7 changed for the tools

TypeScript 7.0's package exported no compiler API: its main export was `lib/version.cjs`, and the
API existed only under `typescript/unstable/*`. Run on 7.0.2, everything that read TypeScript as a
library failed:

| Use | Failure on 7.0.2 | Now |
|---|---|---|
| `scripts/generate-api-docs.mjs` (the gate's `docs` step) | `ts.parseJsonConfigFileContent is not a function` | reads TypeScript 7's `.d.ts` emit and the source's syntax (`scripts/api-docs/`, log 36.F60.9) |
| `scripts/check-console-shape.mjs` (in `lint:check`) | `ts.TypeFlags` is undefined | rule 1 in Biome (`noConsole`, log 36.F60.5); rule 2 through `scripts/type-rules.mjs` (log 36.F60.11) |
| `tests/timer-delays.test.ts` | 52 type errors, and it fails when run | through `scripts/type-rules.mjs` (log 36.F60.11) |
| `tests/vitest-entry.test.ts`, `tests/vitest-consumer.test.ts`, `tests/vitest-plugin.test.ts` | the same | rolldown's parser, `tests/syntax.ts` (log 36.F60.5) |
| `vue-tsc` (the `vapor-sfc` and `vapor-island-cart` builds) | `Package subpath './lib/tsc' is not defined by "exports"` | `examples/shared/check-sfc-types.mjs` (log 36.F60.10) |

Each replacement was measured against the TypeScript 6 call it replaced before it landed, and each
stops, naming the file, on a construct it does not model.

## What needs syntax, and what needs types

Read file by file on 2026-11-27 (log 36.F60.5). The three Vitest tests only read syntax (a file's
imports and augmentations, where an `import()` runs): `tests/syntax.ts` reads it with rolldown's
parser, measured identical to TypeScript 6 over every `.d.ts` in `dist` and `.ts` in `src`. Console
rule 1 needs no types: Biome's `noConsole`.

Two rules ask what TYPE an expression has: console rule 2 (a value interpolated into a message is a
string, number, boolean or bigint) and the timer delays (a delay is a `Delay` or a number literal).
`scripts/type-rules.mjs` asks TypeScript 7's `tsc` as an assignability: it copies `src`, wraps each
examined expression where it stands in a typed helper whose last parameter is a number when the value
passes and `['text' | 'delay', T, site]` when it does not, and reads the failures from `tsc`'s output.
The helpers restate TypeScript 6's flag tests as types. Measured against those flag tests on every
template value, `+` operand and name, member or call argument in `src` (5,568 sites, a probe mode that
wraps far more than the rules do): 5,556 agree, and the 12 that differ are the probe's own wrapping of
type-guard arguments (it stops the guard narrowing); those 12 types, checked directly, get TypeScript
6's verdict (log 36.F60.11).

The API reference prints types from TypeScript 7's declaration emit as TypeScript 6's `typeToString`
did: 486 of 489 entries as before, three with the same properties in another order, where TypeScript
6's order followed what its checker had resolved first (log 36.F60.9).

## The examples' single-file components

vue-tsc runs Volar, and Volar rewrites TypeScript 6's JavaScript `tsc`, so it cannot run on 7
(vuejs/language-tools#5381). The examples use a narrow part of the template language
(interpolations, bound attributes, events, `v-if` chains, `v-for`, `v-model`, three custom
directives, one component with props), so `examples/shared/check-sfc-types.mjs` writes a TypeScript
file per SFC that TypeScript 7 checks: the `<script setup>` code as written, then the template's
expressions as written in a function where the bindings are unwrapped as Vue's proxy unwraps them,
`v-if` is `if` (so a condition narrows its branch), `v-for` is `for ... of`, a handler gets its
element's event type, a directive is called as Vapor calls it and a component's attributes are
checked against its props. A slot, a dynamic argument, a compiler macro or anything else it does not
model stops the check.

Measured against vue-tsc 3.3.14 on the same nine planted mistakes (a script option, a template
binding, a branch that no longer narrows, a `v-for` item, a missing handler, a handler of the
wrong type, a component prop, an inline statement, a `v-if`): each caught by both, seven at the
same line and column; a `v-for` over a nullable source passes both. Vue's own compiled output was
tried first and is no substitute: its render code puts each read behind `_unref()`, which undoes
narrowing, and Vapor's DOM helpers are typed too loosely to check (log 36.F60.10).

## Why `tsc` by path

TypeScript 7 is installed under the name `typescript7`, from the time two versions shared the tree
and both provided a `tsc` command. The scripts call `node node_modules/typescript7/bin/tsc`, a
launcher that finds the native binary for the platform among the optional
`@typescript/typescript-<os>-<cpu>` packages; nothing relies on `node_modules/.bin/tsc`.

## What changed when TypeScript 7 took over `tsc`

- **The JavaScript that ships is the same.** `tsc` only emits the declaration files
  (`emitDeclarationOnly`); Vite and rolldown write the JavaScript. A TypeScript 6 and a
  TypeScript 7 build of one commit have byte-identical `.js` files, so nothing changes for V8 or
  for speed at runtime.
- **The declaration files read the same.** Five `.d.ts` files differ, in the order of union
  members, of `Pick` keys and of optional properties, and in quote style (`'push'` for
  `"push"`): `command-binding`, `router/engine`, `router/outlet`, `router/vapor`,
  `transitions/vapor`. None changes a type. A strict consumer importing all 31 public entries
  (`skipLibCheck: false`) type-checks clean under TypeScript 6 and under TypeScript 7; the same
  consumer fails on a declaration made broken on purpose, under both. The other 16 files that
  differ are `.d.ts.map` source maps.
- **Type checking is about five times faster.** Median of five runs, Apple M3, Node 26.13.0,
  2026-11-13:

  | `tsc --noEmit` on | TypeScript 6.0.3 | TypeScript 7.0.2 |
  |---|---|---|
  | `tsconfig.json` | 1.31 s | 0.26 s |
  | `tsconfig.typecheck.json` | 1.29 s | 0.24 s |
  | `examples/snippets/tsconfig.patterns.json` | 1.11 s | 0.22 s |

  `npm run typecheck`, five projects: 9.0 s before, 1.8 s after. `npm run build`: 2.3 s, 1.7 s.

- **Watch mode** (`npm run dev`) runs on TypeScript 7.

## Every relative import names its `.js`

The package is ESM (`"type": "module"`), and `tsc` copies each import specifier into the `.d.ts` as
written. A project on `moduleResolution: nodenext` or `node16`, TypeScript's setting for Node,
follows a relative import in a declaration file only when it names its file: `'./accepted.js'`,
not `'./accepted'`. Until 2026-12-18 none did. Such a project got every export of every entry as
`any`, and with `skipLibCheck` (most projects) no message said so; `bundler` resolution, which this
repository and Vite projects use, accepts both, so nothing here showed it. Found by the vael-ui
harvest (its 25c443b fixed the same thing), probed, and fixed in `src`: 444 specifiers in 81 files,
`./x` to `./x.js` and a folder to `./x/index.js`. The JavaScript that ships is byte-identical
(all 65 files, against a build of the commit before); only the declaration files change.

`tests/types-nodenext.test.ts` holds it: a project outside the repository with the package
installed as npm installs it checks that no export of any entry in `package.json`'s `exports` is
`any` under nodenext, the same under bundler as a control, that the check names an export that is
`any`, and that `dist` has no TS2834/TS2835 with `skipLibCheck` off. A new relative import without
its `.js` fails it. `src` itself still compiles under `bundler`.

## When to revisit

A TypeScript bump is one bump, `typescript7`, read in the lockfile. Two things move with it and are
the first to check: the API reference (its output is diffed on every run of `npm run docs`) and the
type rules' helpers (their tests plant each violation). TypeScript 7.1 (installed 2026-12-18)
exports an API with no `unstable/*` path (`.`, `./sync`, `./async`, `./ast`); the tools here still
call `bin/tsc` and do not use it. Whether the type rules could ask it directly is an open lead,
not measured.
