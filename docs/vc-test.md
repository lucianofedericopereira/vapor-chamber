# vc-test

vc-test is this library's own test runner. It runs the same test files as Vitest: a test file
imports `vitest`, and vc-test resolves that name to its own runtime (`scripts/vc-test/runtime.mjs`).
Vitest stays installed as the oracle. `scripts/vc-test/compare.mjs` runs both runners on the same
files and compares the status of every test by file and full name. A test that one runner passes and
the other fails is a disagreement, and the run is red until the disagreement is fixed or listed
below as deliberate.

Agreement on a green suite proves little, because a runner that passed everything would agree too.
So the comparison also runs `tests/vc-test-oracle/`, a set of tests written to fail, and both
runners must fail the same ones.

## Running it

```bash
node scripts/vc-test/cli.mjs run [filters...] [-c config] [-t pattern] [--shard=M/N] [--last-failed] [--reporter=json --outputFile=report.json]
node scripts/vc-test/cli.mjs related <changed files...> --run [same options]
node scripts/vc-test/compare.mjs [-c config] [files...]
node scripts/vc-test/compare.mjs related <changed files...>
node scripts/vc-test/compare.mjs -c scripts/vc-test/oracle.config.ts
```

The same commands as npm scripts:

```bash
npm run test:vc          # cli.mjs run, over the whole default project
npm run test:vc:split    # vc-test for the files it supports, Vitest for the rest
npm run test:vc:compare  # both runners over the whole default project
npm run test:vc:oracle   # both runners over tests/vc-test-oracle only
```

`npm test` runs `test:vc:split` and then the vapor project on Vitest. `test:run`, the gate
and the coverage run stay on Vitest until the pieces under "Built, and not yet" land.

## Built, and not yet

Built:
- `run`, with file filters and `-t`.
- The JSON report.
- `split.mjs`: the `npm test` partition, by the causes in "The measured gap".
- Crucible's whole command line (`VitestRunner.php`):
  - `related <files...> --run` selects the test files whose imports reach a changed file. It walks the
    imports Vite's transform reports, static and dynamic, and leaves `node_modules` unwalked. A changed
    setup file reaches every test. On `src/http-errors.ts` it selects every file, as Vitest's
    `related` does, because the setup file reaches the whole library.
  - `--shard=M/N` splits the sorted file list into contiguous runs of whole files, the first shards
    one file larger. It depends on nothing but the list, so every machine computes the same split.
  - `--last-failed` reruns the files that failed in the last run. Every run records its failed files
    in `node_modules/.vc-test/last-run.json`. With no record, every file runs, and vc-test says so.
  - A selection that comes out empty is a successful run of nothing, as Vitest's `related` is.
- The `node`, `happy-dom` and `jsdom` environments. A DOM is one window per file, installed
  over `globalThis` before the setup files and the test module, closed after. `happy-dom` is a
  `GlobalWindow` with `environmentOptions.happyDOM` passed through; `jsdom` is a `JSDOM` made as
  Vitest makes it (an empty HTML document at `http://localhost:3000`, visual, its scripts run)
  with `environmentOptions.jsdom` passed through, and `jsdom` is imported only when a file
  declares it. The environment is vc-test's, the DOM is the package's. The window's own keys are
  installed, and also the members a window keeps on its prototype (jsdom's `addEventListener`,
  `getComputedStyle` and the rest), from Vitest's list of them.
- A DOM file runs on Vite's `client` environment, as under Vitest, so a plugin compiles for the
  browser: `@vitejs/plugin-vue` gives an SFC its DOM render, where `ssr` gives it `ssrRender`. A
  node file stays on `ssr`. On `client`:
  - Modules resolve as Vitest resolves them: with the server conditions, without `module` or the
    browser field, so a bare `vue` is Vue's Node entry. `process.env.NODE_ENV` stays live, so
    `vi.stubEnv('NODE_ENV', ...)` reaches the code.
  - Every module goes through Vite's client transform, ES modules from packages included, except a
    CommonJS file and a `.node` or `.wasm` one, which Node loads. vc-test loads a CommonJS file with
    `require`, and its namespace is the one Node's `import` gives: `default` is `module.exports`,
    and each of its keys reads through to it. Imported instead, Node's ES-module loader would keep
    the module for the whole process. `server.deps.inline` puts a CommonJS package's files through
    Vite. A Node builtin is Node's, never Vite's browser stub.
  - `/@vite/client` is a stub: its `updateStyle` puts a stylesheet into a `<style>` in the head.
  - vc-test's own directory is in `server.fs.allow` beside the workspace root, so its runtime
    loads from outside a project.
- A test file can be written in Markdown: `*.test.md`, prose around its code. Its `js` blocks are
  the code, in order, as one module; every other line, prose and other fences alike (a `text`
  block too, whatever it holds), is blank in the module, so a test's line is its line in the
  `.md` and a failure points there. Fences follow CommonMark (three or more backticks or tildes,
  up to three spaces of indent). The default include takes `**/*.test.md`; a config that sets its
  own `include` names the pattern itself. The rules are Crucible's for `.crucible.md` (its
  DESIGN.md D-208), for JavaScript. Vitest does not run these files.
- A `.crucible.md` is read by the same rule (Crucible's D-211): its `js` blocks are this runner's
  code and its `php` ones are Crucible's, so one document is one module here and one test file
  there. The default include takes `**/*.crucible.md` too, and a document with no `js` block is
  left out rather than run as an empty suite.
- A `ts` or `typescript` fence is TypeScript's: the module is transpiled with Vite's Oxc
  transform, and the map it returns points at the Markdown, so a failure still names the `.md`'s
  line. Types are stripped, not checked - vc-test is a runner, not the type system. A `tsx` or
  `jsx` fence is refused by name: JSX is not configured.
- Stylesheets as Vitest has them: a file `test.css` includes goes through Vite, and any other is
  blank. `css: true` includes every one. A CSS module is not built, and importing one fails by name.
- `server.deps.inline` is passed to the `ssr` environment as `ssr.noExternal`, so an inlined
  package goes through Vite and sees the project's aliases.
- `import.meta.env` is live: Vite's static assignment is replaced with vc-test's proxy, so
  `vi.stubEnv` reaches it.
- Module mocks: `vi.mock` and `vi.unmock` are hoisted above the imports, as are the
  `vi.hoisted` declarations their factories read. Factories run once per registration, may be
  async, and receive `importOriginal`; `vi.doMock` and `vi.doUnmock` apply to the next import
  after `vi.resetModules()`, and `vi.importActual` reads the real module. A mock is matched by
  resolved module id, so one `vi.mock('vue', ...)` covers every importer. A factory is required;
  automocking is not built.
- The library's own testing entry (`src/vitest.ts`) runs under vc-test: its matchers, tapped
  shared bus and fixtures are the same ones the suite uses. `tests/vc-test-integration.test.ts`
  pins that contract on this runner and is opt-in (`VC_TEST_INTEGRATION=1`); the Vitest forms of
  the entry stay in `on-vitest.json`.
- Hooks, `.each`, `.for`, `.only`, `.skip`, `.skipIf`, `.todo`, `.fails` and `.extend`.
- `expect`, with the matchers and asymmetric matchers in Scope below.
- `vi`: spies, stubs, fake timers, `waitFor` and `resetModules`.
- The fake clock's rules:
  - Timers due at one time run in this order: immediates first, then the order they were created.
  - A 0 ms timer set while a timer runs is due 1 ms later.
  - A timer that throws does not stop the others; the advance raises the first error at the end.
  - Each timer records where it was created, and the loop-limit error names it.
- `globalSetup` with `inject`.
- A config plugin's `configureVitest` hook.
- Fixtures:
  - A fixture may destructure other fixtures, and the context may be any parameter (`it.for`).
  - Fixture names are parsed once and cached on the function; a wrapper carries the names of the
    function it wraps.
  - A dependency cycle fails the test and names the chain. So does `use()` called twice or never.
- Matcher messages printed in Vitest's shapes: `utils.stringify` and `utils.diff` as Vitest prints
  them, and `chai.util.inspect` as chai prints it.
  - A DOM node prints as its markup, attributes sorted, and a node list as a list of them, as
    pretty-format's DOM plugins print them; a value whose print reaches 10,000 characters prints
    again at half the depth. `tests/vc-test-consumer.test.ts` prints the same values under both
    runners and compares them whole.
- `scripts/vc-test/on-vitest.json`: empty today. The library's Vitest integration files run on
  vc-test; `tests/vitest-consumer.test.ts` still packs the library and runs a real Vitest in a
  subprocess, so the integration is measured against the real thing. A file only Vitest can run
  belongs in the manifest.
- Module loading as Vitest does it:
  - `__dirname` and `__filename` are defined.
  - Exports are spyable.
  - A named import an external package lacks reads as `undefined`.
  - A file outside the root resolves bare imports from the root.
  - An external module's entry is evaluated again for each file: its URL carries a per-file query,
    so a module-scope write such as Vue's `__VUE_HMR_RUNTIME__` happens again for that file, as it
    does under Vitest's per-file process. A dynamic import and an external module load also cross a
    task, so a module's background import (the Vue probe) cannot land before the code that started
    it resumes.
- A console of the file's own: Node's process warnings stay out of a test's `console.error` spy.
- The config's console policy: `onConsoleLog` sees each log's text and type and drops it on `false`;
  `silent: true` drops every log; `silent: 'passed-only'` holds a running test's logs, hooks
  included, and prints them only when the test fails. A log outside a test prints at once.
- v8 coverage: `--coverage` (or `test.coverage.enabled`) starts V8 precise coverage, gives every
  evaluated module a source URL, and maps its ranges through Vite's sourcemap with
  `ast-v8-to-istanbul`, the converter Vitest's own v8 provider uses. The configured istanbul
  reporters write `coverage/coverage-final.json` and `coverage-summary.json`, and the thresholds
  are checked per axis. A file counts as under Vitest:
  - The converter reads the code Vite produced with Vite's own map, and is given the length of
    what runs before it as the wrapper: `(async function anonymous(...) {` and the strict line.
    Nothing is rewritten in between: `import.meta.env` is swapped for a global of the same length
    before Vite sees it, so a map never shifts.
  - Code Vite wrote into a module (its imports, exports, env object, CommonJS interop) is left
    out, as Vitest's provider leaves it out.
  - A module with a query (`?raw`, `?url`) is not the source, and is left out; so is a test file
    whose mocks were hoisted.
  - The files counted are the ones Vitest counts: none outside the root unless `allowExternal`,
    and never a setup file, a test file (the run's include patterns), a config file, a virtual
    module or a package; with no `include`, every other file a test loaded, and an include that
    names a directory takes everything in it. vc-test's own runtime is never counted.
  - `--coverage-raw <dir>` writes the bare istanbul map there and nothing else, no reporter and no
    threshold, from one process or from the pool.

  Measured on 2026-12-01 against Vitest on the panel's 213 source files: statements and lines
  equal (7519 of 8372, 5599 of 6154), branches one apart. Functions differ in 12 SFCs only,
  where Vitest's whole-suite merge drops functions no test called, which its own one-file run
  counts (`DbStructure.vue`: 83 in Vitest's whole run, 88 in its own one-file run and in
  vc-test's). This repository's own figure: 100% on every axis.
- Files run in parallel: a pool of child processes, default `min(4, cpus)`, with `--maxWorkers` and
  `VC_MAX_WORKERS` to change it. A child runs one environment, so a DOM module is not first loaded
  under `node`; the children are split between environments by file count, one each and the rest by
  largest remainder. A group of 405 node files and one of 105 DOM files at four workers takes three
  node children and one DOM child; an equal 2/2 split left the DOM children idle for the last part
  of the run. Reports and coverage merge by file, in file order, and each file's `startTime` and
  `endTime` in the JSON cover its own run, as Vitest's do. `--shard` stays for CI.
- A file ends as its own process would under Vitest. Files share a pool child, so when a file ends:
  - the timers it left pending are cleared, and the BroadcastChannels it left open are closed;
  - for a DOM file, every CommonJS module vc-test did not load itself leaves Node's require cache,
    before the file and after it, so the file loads its own.

  Without this, an open channel answers the next file's store as an old tab, and a pending timer
  writes into the next file's storage. A CommonJS Vue a config plugin loaded (`@vitejs/plugin-vue`
  requires it) holds `document` as null, because no window existed yet. A node file keeps one copy
  of each CommonJS module for its process: on `ssr`, Node itself imports an ES-module entry such as
  `vue/index.mjs`, and Node's ES-module loader keeps the CommonJS it reaches. A drop there would
  leave two copies of Vue side by side. The pool runs one environment per child, so the two rules
  never meet.
- `vc-mcp` (`scripts/vc-test/mcp.mjs`, bin `bin/vc-mcp.mjs`): vc-test as MCP tools for an
  agent, `runTests`, `getTestResults` and `getCoverageGaps`. Each call is a fresh vc-test, so an
  edit is always seen and a `*.test.md` runs and counts; the gap list reads the `--coverage-raw`
  map, so the project's thresholds never refuse it. A refusal is a coded `VcMcpError`:
  `test:invalid:files`, `test:missing:run`, `test:missing:coverage`. A project on Vitest keeps
  `vc-vitest-mcp`; a project on vc-test uses `vc-mcp`. `tests/vc-mcp-server.test.ts`.
- The process exits once its report is written, so a handle a test left open (a listening port)
  does not keep it running.
- A run whose event loop runs empty before its report fails, naming the test it stopped in. That
  happens when a test waits on a promise nothing settles and no timeout ends it (`testTimeout: 0`).
  Node would exit 0 with no report, a green run that never finished.

Not built yet: nothing this repository's suite calls. `jsdom` is built for a project that declares
it (the panel's seven files); this repository has none beyond `tests/vc-test-dom.test.ts`.

## Crucible

`node scripts/vc-test/cli.mjs --crucible-worker <rules.json> <root> <filter>` makes vc-test a worker
of Crucible's JavaScript side (its `crates/js/PROTOCOL.md`): files on stdin, one a line; Crucible's
events on stdout, a test at a time; a `done` line after each file. A project names it as a runner
in `crucible.toml` (the namespaced shape, schema 2):

```toml
[js]
runner = "vc-test"
node = "node"                 # optional; also [js.runners.vc-test] node

[js.runners.vc-test]
script = "scripts/vc-test/cli.mjs"

[scan]
js = ["**/*.test.*", "**/*.spec.*"]   # standalone files; optional
```

`*.crucible.md` `js`/`ts` cells run with the worker without any `[scan] js`; a document (or an
ancestor `crucible.md` scope) can pick the runner per file with frontmatter:

```md
---
crucible:
  js_runner: vc-test
---
```

`crucible.js_runner` accepts `built-in` or a `[js.runners.<name>]` name; standalone files use the
project's `[js] runner`. `[js] include`/`exclude` in `crucible.toml` narrow which files Crucible
sends to the worker. `node scripts/vc-test/crucible-conformance.mjs <crucible>` pins this path
against the real binary, including Markdown cells, related selection and coverage.
Crucible discovers and selects the files; the worker still reads its own config for setup,
timeouts, environment and isolation.

The files run as under `run`: the same config, setup files and isolation. What the protocol adds:
- Outcomes: `pass`, `fail` (an `AssertionError`), `error` (anything else thrown, and an unhandled
  error), `skip`, `incomplete` (a todo) and `risky` (passed with no `expect`).
- A file that does not load, or whose `beforeAll`/`afterAll` throws, ends with code 2.
- The worker keeps stdin: a test reads a stand-in `process.stdin`, a new one each file.
- One environment a process, as in `runPool`: a file of another runs on a worker of its own.
- Under `CRUCIBLE_JS_COVERAGE`, V8's ranges per test, raw, for Crucible to turn into lines.

Tests: `tests/vc-test-crucible-worker.test.ts`. Code: `scripts/vc-test/crucible.mjs`.
The cross-repo job `crucible-worker` in `.github/workflows/ci.yml` builds the real
`cargo-crucible` binary from `cruciblerust/crucible` and runs
`node scripts/vc-test/crucible-conformance.mjs <binary>`: a temp project declares vc-test as its
`js` runner, then `--coverage` and `--related` must produce the expected events, selection, exit
code and coverage-lines artifact. Run it locally with
`node scripts/vc-test/crucible-conformance.mjs ../crucible/target/debug/cargo-crucible`.

## The measured gap

Measured on 2026-12-01 over the whole default project: 509 files and 5073 tests. vc-test passes all
509, with 5064 passed and 9 skipped (5 of them the opt-in integration file). Its coverage is 100% on
lines, statements, functions and branches, above the 98% floors. Nothing in this
repository is left on Vitest and there is no measured gap: `vitest-only.json` and
`on-vitest.json` are both empty.

So `npm test` runs all 508 default files on vc-test directly. The 17 files of `tests/vapor/` keep
their own Vitest run after it, and `tests/browser/` stays on `vitest.browser.config.ts` in CI.
`scripts/vc-test/split.mjs` is kept for a project that needs a manifest: `vitest-only.json` for a
measured cause, and `on-vitest.json` for a file only Vitest can run.
`split.mjs --list` prints the partition, and the script fails if a listed file is no longer in the
project. A file leaves a manifest when vc-test covers the cause.

## Found in the suite

- **The async Vue probe and tests written before it lands.** `tests/chamber-vapor-available.test.ts`
  asserts that `defineVaporAsyncComponent()` returns `null` with Vapor absent, and three more files
  (`chamber-gaps`, `vapor-sfc-prod-detection`, `vapor-async-seed`) assert a state the probe could
  already have changed. Under vc-test the probe settled inside the importing module's own await, so
  the assertions saw the post-probe state. A dynamic or external import now crosses a task, as
  Vitest's worker does, which restores the order. `vapor-async-seed` also defines
  `__VC_WIRED_BUILD__`, the second constant a wired build sets and the one that turns the probe off,
  and reloads before importing: without it the assertion measured when the probe landed rather than
  what `src/vapor` seeds. Measured on 2026-11-30.

## Scope: what this suite uses, and nothing else

vc-test implements only the parts of Vitest that this repository's suite calls. Counted on
2026-11-30 over `tests/` (538 files). A feature with no use here is out until a test needs it.

**Tests and hooks.**
- `describe`, `it` and `test`.
- `.each`: 65 on `it`, 20 on `describe`.
- `it.for` (1), `.skipIf` (17), `it.fails` (3), `.extend` (4).
- `beforeAll` (125), `afterAll` (121), `beforeEach` and `afterEach`.
- The test context is read only as `{ task }`: `src/vitest.ts` and one test do. No test passes
  per-test options (`retry`, `timeout`, `repeats`).

**`expect`.**
- The matchers the suites call, led by `toBe` (4,257), `toEqual` (2,630), `toContain`,
  `toHaveLength`, `toMatchObject`, `toThrow` and the mock matchers.
- The asymmetric matchers: `any`, `anything`, `objectContaining`, `arrayContaining`,
  `stringContaining`, `stringMatching`.
- Also `.rejects` (1), `expect.extend` (4) and `expect.unreachable` (2).
- The library's matchers (`toSucceedWith`, `toFailWith`, the dispatch and tool matchers) come from
  `src/vitest-pure.ts`, through `expect.extend` and the matcher context it reads.

**`vi`.**
- Spies: `spyOn` (502), `fn` (465), `restoreAllMocks` (93).
- Stubs: `stubGlobal` (265) with `unstubAllGlobals` (120), and `stubEnv` (37) with `unstubAllEnvs` (29).
- Modules: `resetModules` (216).
- Fake timers: `useFakeTimers` (142), `useRealTimers` (77), `advanceTimersByTimeAsync` (208),
  `advanceTimersByTime` (29), `runAllTimersAsync` (36), `setSystemTime` (13), `getTimerCount` (12).
- Waiting: `waitFor` (63).
- Module mocks: `vi.mock` (23) and `vi.doMock` (18), **each with a factory**, plus `doUnmock` (14),
  `hoisted` (15) and `importActual` (3). No test uses automocking, so vc-test has none.

**`inject`** (11): values a global setup file or a plugin provides.

**Environments.**
- `node`.
- `happy-dom`: 179 files declare it by docblock.
- `jsdom`: none here; built for a project that declares it, and `tests/vc-test-dom.test.ts` pins it.

**Configuration the suites set.**
- `globals`, `environment`, `environmentOptions.happyDOM.settings`, `include`, `exclude`.
- `setupFiles` and `globalSetup`.
- `restoreMocks`, `unstubGlobals`, `unstubEnvs`, `clearMocks: false`.
- `testTimeout` and `hookTimeout`.
- `resolve.alias` and the Vite plugins, read from the same config file as Vitest reads.
- `server.deps.inline` and `css.include`.
- `onConsoleLog` and `silent: 'passed-only'`.
- v8 coverage with `include`, `exclude` and `thresholds`.

**The command line Crucible drives** (`VitestRunner.php`):
- `run` and `related <files> --run`;
- `--testNamePattern`, `--shard` and `--last-failed`;
- `--reporter=json --outputFile=<file>`, writing Vitest's JSON shape.

### Out of scope

| Feature | Uses | Where it stays |
|---|---|---|
| Browser mode | 15 files under `tests/browser/` | on Vitest (`vitest.browser.config.ts`) |
| `bench` | 75 | on `vitest bench` |
| `expectTypeOf`, `assertType` | 45, 9 | type-level only: vc-test runs them as no-ops, and `tsc -p tsconfig.tests.json` checks them |
| Snapshots, `.concurrent`, `expect.poll`, `expect.soft`, `expect.assertions`, `.resolves`, automocking | 0 | not built |
| Watch mode and the UI | none | Crucible's watch loop calls `related` |

## Harvested from Playwright Test

Playwright 1.65.1, the version this repository installs. Each entry is a mechanism and the source line
that implements it, under `https://github.com/microsoft/playwright/blob/v1.65.1/`. The last part of
each entry names the vc-test item it bears on.

### Fake clock (`packages/injected/src/clock.ts`)

- **No heap.** The next timer is a linear scan that compares due time, then immediates before other
  timers, then creation time, then id (`_firstTimer`, L337-346; `compareTimers`, L625-651). vc-test
  orders timers the same way (`before` in `vi.mjs`).
- **A 0 ms timer set while a timer fires is due 1 ms later** (`addTimer`, L322:
  `delay || (this._duringTick ? 1 : 0)`), so a timer that re-arms itself at 0 cannot loop forever
  inside one advance. vc-test does the same.
- **Delay normalization:** a non-finite delay is 0, a delay above 2^31-1 is 1, and a negative one is 0
  (L311-315, `maxTimeout` L653). vc-test matches this for `setTimeout`.
- **A timer that throws does not stop the advance.** The first error is kept, every due timer still
  runs, and the error is thrown once the clock reaches the target (`_runTo`, L179-197). vc-test does
  the same.
- **One real task between timers** (`_callFirstTimer`, L396: `await postTask`). This is vc-test's
  `yieldReal`.
- **Fast-forward and run-for are two operations.** `runFor` fires every timer due on the way
  (L170-177). `fastForward` moves every due timer to the target and fires each once, "like closing
  the laptop lid" (L291-299). Vitest's API has only the first.
- **Time that follows the real clock**, in 100 ms steps, between `resume()` and `pauseAt()`
  (`_updateRealTimeTimer`, L224-268).
- **Fake timer ids start at 1e12**, so they never collide with native ids (L654).
- **Each timer records `new Error()` when it is created** (L325), so the code that armed a timer
  can be found. vc-test does the same.

### Fixtures (`packages/playwright/src/common/fixtures.ts`, `src/worker/fixtureRunner.ts`)

- **Parameter names come from the function's source, with comments removed first.** The first
  parameter must destructure an object, and a rest property is a load error
  (`innerFixtureParameterNames`, fixtures.ts L292-315; `filterOutComments`, L317-339;
  `splitByComma`, L341-361).
- **The parsed names are cached on the function** (`signatureSymbol`, L280-286). A wrapper inherits
  them from the function it wraps (`inheritFixtureNames`, L288-290). vc-test does the same
  (`fixtureNames` and `wrap` in `runtime.mjs`).
- **A dependency cycle is a load error that names the chain.** A worker-scope fixture may not depend
  on a test-scope one (fixtures.ts L191-216).
- **Setup runs depth-first over dependencies** (`_collectFixturesInSetupOrder`, fixtureRunner.ts
  L203-211). Calling `use()` twice throws (L111-112). A factory that returns without calling
  `use()` throws (L125-126). A throw before `use()` fails setup; a throw after it surfaces at
  teardown (L127-133).
- **Teardown runs in reverse.** A fixture's users are torn down before it. The first error is kept
  and the remaining teardowns still run (L174-180, L213-230). A teardown whose time slot is spent
  is skipped, so one timeout does not cascade (L141-143).

### Timeouts (`packages/playwright/src/worker/timeoutManager.ts`)

- **Every runnable runs in a time slot**: the test, each hook, each fixture. A fixture may have a
  slot of its own (L25-44, `withRunnable` L90-122).
- **1 ms is added to each deadline**, because Node can fire a timer early (L133-136).
- **A timeout error names what timed out**: setting up fixture X, the `beforeEach` hook, worker
  teardown. It carries that runnable's location (L172-219).
- **`test.slow()` triples the slot** (L147-155).

### Workers and errors (`src/worker/workerMain.ts`, `src/runner/processHost.ts`, `src/runner/sigIntWatcher.ts`)

- **An unhandled error fails the test that was running.** With no test running, it is a fatal
  error, and the worker stops (`unhandledError`, workerMain.ts L165-197). This is the behavior
  Vitest closed as not planned (#3412).
- **Stopping a worker:** the runner sends `__stop__`, then waits while the worker sends heartbeats.
  It kills the process tree only once the heartbeats stop (`stop`, processHost.ts L164-193;
  `_forceKill`, L195-198). This answers Vitest #11371 and #11571.
- **Ctrl-C:** the first signal starts a graceful shutdown. Repeats within 1 s are ignored, because
  npm sends duplicates. After that the handler is removed, so a second Ctrl-C kills at once
  (sigIntWatcher.ts L45-105). This answers Vitest #11548.

### Reporting and selection

- **The JSON report has a top-level `errors` array** for errors outside any test
  (`src/reporters/json.ts` L34, L59-60, L88). vc-test writes such an error as a failed entry
  instead, because Crucible reads only `testResults`.
- **`--last-failed`:** at the end of a run, the ids of failed tests and tests that did not run go to
  `.last-run.json` (`src/runner/lastRun.ts` L29, L77-85). A later run reads them back (L54-59).
- **`--only-changed`:** the changed files are `git ls-files --others` plus
  `git diff <base> --name-only` (`src/runner/vcs.ts` L52-57). The tests they reach come from the
  dependency map the TypeScript transform records as it compiles each file
  (`src/transform/compilationCache.ts`: `fileDependencies` L67 and L247, `affectedTestFiles`
  L261-277). This is what `related` needs, built without a second module graph.
- **Sharding by weight:** the test groups (whole files unless the file runs its tests in parallel)
  are split into shards whose sizes follow given weights. Each group goes to the shard holding its
  first test (`filterForShard`, `src/runner/testGroups.ts` L151-190).
- **`expect.poll`** retries the matcher at intervals of 100, 250, 500 and 1000 ms until a deadline
  (`src/matchers/expect.ts` L275-277, L439-453). **`expect.soft`** and **`expect.configure`** are
  flags on the same matcher builder (L258-273).

### Component tests in a browser (`docs/src/test-components-js.md`, `src/index.ts`)

- **The experimental `ct-react` and `ct-vue` packages are removed.** Their own bundler and config
  dialect kept them experimental (doc L23, L28-37).
- **The replacement is a "story gallery":** one page served by the project's own dev server, with
  its aliases, plugins and CSS. It exposes `window.mount({ story, props })` and
  `window.unmount()` (doc L41-47, L69-72).
- **A built-in `mount` fixture** navigates to `baseURL`, calls `window.mount`, and returns a locator
  for the root (`src/index.ts` L507-529). Tests run in Node; components run in a real browser
  (doc L20).

**On the DOM environments:** Playwright has no DOM inside Node. Its only DOM is a real browser
page, reached as above. So it offers no stand-in for `happy-dom` or `jsdom`. Either vc-test loads
`happy-dom` as Vitest does, or those files run in a browser page. Which DOM APIs the 179 happy-dom
files touch is not measured.

## What Vitest gets wrong, and what vc-test does instead

Read from Vitest's open issues on 2026-11-30. Each entry names the defect, then what vc-test does.
"Now" entries are in the pilot. "Later" entries wait for the piece of the runner they belong to.
Where vc-test deliberately differs from Vitest, the comparison lists that test as a known divergence,
and a case in `tests/vc-test-oracle/` shows the difference.

### Now

- **`mockRestore()` restores twice.** It leaves its restore registered, so the next
  `restoreAllMocks()` (which `restoreMocks: true` runs before every test) writes the old original back
  over whatever was assigned since. With a spy on `setTimeout` under fake timers, the dead fake
  `setTimeout` is reinstalled, and no real timer fires again in that process
  ([#11811](https://github.com/vitest-dev/vitest/issues/11811)). In vc-test, a spy's restore runs at
  most once: `mockRestore()` removes it from the registry.
- **`refresh()` on a fake timer breaks the timer order.** The fake-timer library updates the
  timer's due time before removing it from its heap, so the heap goes out of order, and a later timer
  fires first while `Date.now()` goes back
  ([#12103](https://github.com/vitest-dev/vitest/issues/12103)). vc-test's fake clock has no heap.
  It picks the next due timer by `(callAt, id)` on every step, and `refresh()` reschedules the timer
  in place.
- **`setInterval` with 0 or a negative delay.** A 0 interval runs every repetition in one advance,
  and a negative one takes some other delay
  ([#3874](https://github.com/vitest-dev/vitest/issues/3874)). In vc-test, an interval below 1 ms is
  1 ms, so each advance runs one repetition per millisecond. `setTimeout(fn, 0)` stays due at the
  current instant, as the suites' tests expect from Vitest.
- **The JSON report drops unhandled errors.** The process exits non-zero, but `success` reads `true`
  and the error itself is not in the file
  ([#8669](https://github.com/vitest-dev/vitest/issues/8669)). Crucible reads only that file. vc-test
  writes `success: false` and adds a failed entry, named after the file and the test that was running,
  with the error's message, so the error reaches Crucible's report.

### Later

- **A rejection left unhandled until the test ends passes the test.** Vitest closed this as not
  planned ([#3412](https://github.com/vitest-dev/vitest/issues/3412)). vc-test can fail the test it
  happened in.
- **Fake timers leak between tests.** `useFakeTimers()` is a global switch, and a test that forgets
  `useRealTimers()` hands fake time to the next one
  ([#5750](https://github.com/vitest-dev/vitest/issues/5750),
  [#12142](https://github.com/vitest-dev/vitest/issues/12142)). vc-test can report fake timers left
  installed when a test ends.
- **Warnings and logs cannot fail a test**
  ([#8037](https://github.com/vitest-dev/vitest/issues/8037)). A suite that needs this does it by
  hand for the library's reports.
- **Mocks leak between files without isolation, and setup files can defeat `vi.mock`.** Under
  `isolate: false`, a file receives another file's mock
  ([#11152](https://github.com/vitest-dev/vitest/issues/11152)). A module that a setup file already
  loaded ignores a later `vi.mock`
  ([#10104](https://github.com/vitest-dev/vitest/issues/10104)), and `doMock` called from an imported
  module does nothing ([#3284](https://github.com/vitest-dev/vitest/issues/3284)). These belong to the
  mocking work: vc-test resolves a mock when a module is fetched, per file, rather than by patching
  a shared cache.
- **v8 coverage with inlined dependencies crashes with "Session is not connected"**
  ([#7950](https://github.com/vitest-dev/vitest/issues/7950)). A project that inlines vapor-chamber
  (`server.deps.inline`) and measures v8 coverage is that configuration.
- **Ctrl-C in `vitest run` skips cleanup.** `signal`, `onTestFinished` and `afterAll` never run
  ([#11548](https://github.com/vitest-dev/vitest/issues/11548)).
- **Stuck workers are never killed**, so a run can hang after it has finished
  ([#11371](https://github.com/vitest-dev/vitest/issues/11371),
  [#11571](https://github.com/vitest-dev/vitest/issues/11571)).
- **`vitest run` re-reads the tsconfig chain on every resolution** since 5.0.0-beta.7
  ([#11764](https://github.com/vitest-dev/vitest/issues/11764)). This applies once vc-test resolves
  through its own server settings.
- **A fixture's startup time is counted in the first test that uses it**
  ([#9303](https://github.com/vitest-dev/vitest/issues/9303)).
- **`expect(x)` with no matcher passes silently**
  ([#10110](https://github.com/vitest-dev/vitest/issues/10110)). vc-test can fail a test that leaves an
  `expect` without a matcher.

### Kept as Vitest has it

- **`toEqual` treats `+0` and `-0` as different**
  ([#7667](https://github.com/vitest-dev/vitest/issues/7667)). This is the documented Jest semantics,
  and 2,630 `toEqual` calls in this suite were written against it.
