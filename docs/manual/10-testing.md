# 10. Testing

This chapter tests an app's commands. The Vitest integration, with matchers, fixtures, stubs and
an MCP server for agents, is [integrations/vitest.md](../integrations/vitest.md).

## Assert on dispatches

On Vitest 5, `setupFiles: ['vapor-chamber/vitest']` tests the real bus with matchers such as
`expect(bus).toHaveBeenDispatchedWith('cartAdd', { qty: 1 })`. See
[docs/integrations/vitest.md](../integrations/vitest.md).

`createTestBus()` records every dispatched command without running real handlers.

```typescript
import { createTestBus, setCommandBus, resetCommandBus, type TestBus } from 'vapor-chamber';

let bus: TestBus;
beforeEach(() => { bus = createTestBus(); setCommandBus(bus); });
afterEach(()  => { resetCommandBus(); });

it('dispatches cartAdd on click', () => {
  expect(bus.wasDispatched('cartAdd')).toBe(true);
  expect(bus.getDispatched('cartAdd')[0].cmd.payload).toEqual({ quantity: 1 });
});
```

## Replay a command sequence

```typescript
const snap = bus.snapshot();          // RecordedDispatch[], a deep copy: editing it changes no record
bus.travelTo(1);                      // commands 0..1 inclusive
bus.travelToAction('cartAdd');        // up to last occurrence
bus.travelTo(999);                    // out-of-range indices clamp
```

## Test a Vapor component

A test that mounts a Vapor component needs two settings in `vitest.config.ts`. A production build
needs neither ([5. Vue](./05-vue.md)).

```typescript vapor-alias
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [{ find: /^vue$/, replacement: 'vue/dist/vue.runtime-with-vapor.esm-browser.js' }],
  },
  test: {
    environment: 'happy-dom',
    server: { deps: { inline: ['vapor-chamber'] } },
  },
});
```

- **The alias gives a bare `vue` Vapor.** Under Vitest a bare `vue` resolves to a build without it,
  and `createVaporApp` is `undefined`.
- **Keep the regex.** `/^vue$/` matches only the bare name, so a `vue/dist/...` import still reaches
  its file.
- **`inline` puts vapor-chamber on the same Vue.** Without it the library in `node_modules` loads
  its own `vue`, past the alias. The app and the library are then two disconnected reactivity
  instances. Since Vue 3.6.0-rc.17 the failure is silent: the copies share the current component,
  so `useRouter()` finds the router, but a view renders the first route and never follows a
  navigation. Up to rc.16, `useRouter()` threw `no router provided`.
- **Alias to this file, not to `vue.runtime.esm-bundler.js`.** Under Vitest on Vue 3.6.0-rc.15 that
  entry loads, but it is a second module beside a deep import of this file, and a Vapor app cannot
  mount: its nested `@vue/*` imports reach runtime-core's CJS builds, which lack `initFeatureFlags`
  (only the ESM build has it). On 3.6.0-rc.14 the entry threw `createInternalObject is not a
  function` at load.[^vapor-alias]

[^vapor-alias]: The block above runs as written in a packed, installed project, with a control for
    each setting: `tests/vapor-alias-consumer.test.ts`.

## The library's own runner, vc-test (pre-release)

The repository also runs its suite on vc-test, its own runner in `scripts/vc-test/`. It is not a
replacement for the Vitest integration above: it is a replacement for Vitest itself, and it is
early. vc-test reads the same `vitest.config.ts`, runs the same test files, resolves their `vitest`
import to its own runtime, and writes Vitest's JSON report shape. The point is to own the runner
without giving up the referee: Vitest stays installed, and `compare.mjs` runs both runners on the
same files and compares the status of every test by file and full name.
[`tests/vc-test-oracle/`](../../tests/vc-test-oracle) holds cases written to fail, so a run where
both runners pass everything cannot prove agreement. A difference the project has decided to keep
is listed in [`scripts/vc-test/divergences.json`](../../scripts/vc-test/divergences.json).

The runner is a pre-release, and the gap is measured. On 2026-11-30 the default project had 505
files and 5047 tests. Vitest was green. vc-test ran 498 of those files (the seven that test the
Vitest integration are skipped), passed 386 and failed 112: 104 files declare `happy-dom`; 11 use
`vi.mock`/`vi.doMock`, 4 of them declaring both, so 7 are mock-only; and one is the Vue-probe
timing case under [vc-test.md](../vc-test.md#found-in-the-suite). It still has no
`onConsoleLog`/`silent`, no v8 coverage, and runs files one at a time in one process.

So `npm test` runs each default file once, on the runner that can run it: 386 on vc-test and 119 on
Vitest, through `scripts/vc-test/split.mjs`, then the vapor project on Vitest as before. The split
reads the environment and `vi.mock` declarations from the file, so a new test that needs them goes
to Vitest without a list to edit. A full `npm run test:vc` is red until the gap closes;
`npm run test:vc:split` is the green path. The gate, `test:run` and coverage stay on Vitest.

The commands, from the repository root:

```bash
npm run test:vc:split                   # the split npm test runs
npm run test:vc                         # the whole default project on vc-test
npm run test:vc:compare                 # both runners over the same files
npm run test:vc:oracle                  # both runners over tests/vc-test-oracle only
npm run test:vc:compare -- tests/abort.test.ts
```

Writing a test is unchanged. It is a Vitest test, written as the chapter above shows, and vc-test
is meant to run it as written. vc-test grows only when the suite calls a feature it lacks; the
scope section in [vc-test.md](../vc-test.md) is the list of what the suites actually use, so the
runner does not grow a feature no test exercises.

Next: [11. Laravel](./11-laravel.md).
