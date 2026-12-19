/**
 * vapor-chamber - Vite plugins: HMR (serve) and build-time Vue wiring (build)
 *
 * Three plugins (the history is in CHANGELOG.md):
 *   - `vaporChamberHMR()`, serve-only: marks each hot update, so the stores
 *     keep their states and a handler registered again raises no warning.
 *   - `vaporChamberWire()`: in a build it resolves the bare 'vapor-chamber'
 *     specifier to a virtual module that imports 'vapor-chamber/vue' (or
 *     '/vapor') for its side effect and re-exports the real root, so an app
 *     importing from the root is wired in production with no import changed.
 *     It also defines `__VC_WIRED_BUILD__` there, which folds the root's
 *     runtime Vue probe out of the build (chamber.ts).
 *     Under the dev server it does not redirect and defines `__VC_WIRED__`,
 *     which chamber.ts's DEV probe hint reads: a dev-time redirect over a
 *     pre-bundled install put two chamber modules in the page (see the
 *     function's note). In both it defines `__VC_LEAN__`, the build profile
 *     (the `profile` option), unless the app defines it.
 *   - `vaporChamberTest()`: the Vitest plugin for `vapor-chamber/vitest`
 *     (setup file, shared-bus exclusions, the island project).
 *
 * The rules the HMR shim keeps:
 *   - SCRIPTS ONLY. `enforce: 'pre'` runs ahead of @vitejs/plugin-vue, and
 *     compiler-sfc discards text outside every block without a diagnostic, so
 *     a shim prepended to an SFC is never delivered. The shim goes on the SAME
 *     line as the first import, so no line moves and Vite's identity source
 *     map stays correct (see transform()).
 *   - It primes the library's Vue slot (`globalThis.__VAPOR_CHAMBER_VUE__`,
 *     never Vue's own `__VUE__`) from the consumer's 'vue' through a
 *     companion virtual module that evaluates before 'vapor-chamber': the
 *     async probe's bare-specifier import cannot resolve in a browser, so
 *     without it `createVaporChamberApp()` throws on every dev page load. The
 *     module is emitted only when 'vue' resolves.
 *   - The bus is persisted at most once per HMR update however many parent
 *     reloads fire (Vue dedupes them too), and inside try/catch, so a failed
 *     pass cannot latch global state (Vue resets its own `isHmrUpdating` flag
 *     the same way, 991a885).
 *   - `__vapor` is tracked across reloads, so a component switching render
 *     mode keeps its bus state.
 *   - The preserved bus is why a hot reload must tear down the old
 *     generation's listeners: Vue's per-render EffectScope (rc.6, 9ab65a1)
 *     disposes the setup scopes `useCommand()` hangs its cleanup on, and
 *     without it one dispatch fired a listener once per generation ever
 *     rendered (tests/hmr-render-scope-fixture.test.ts).
 *
 * The shared bus lives in the library's module, which a hot update of the
 * app's modules does not re-run, so it keeps its handlers with or without
 * this plugin. A module that builds its own bus gets a new one on each re-run.
 * The plugin marks each update, so a store a re-run module replaces keeps its
 * state (store-base.ts) and the handlers it registers again raise no
 * overwrite warning (command-bus.ts register()). Without the plugin, the store
 * starts from `state()` and each action registered again warns. Other state a
 * re-run module creates, such as a `signal()`, is built again from its
 * initial value. tests/examples/feature-vite-hmr.test.ts,
 * tests/register-hot-update.test.ts.
 *
 * Tested against:
 *   - Vite >= 7.0.0 (programmatic build API + library mode)
 *   - @vitejs/plugin-vue >= 5.0.0 (Vue 3.6 Vapor SFC support - earlier
 *     plugin-vue versions only handle 3.5 VDOM and silently skip vapor blocks)
 *   - Vue in the peer range of package.json: 3.5 (composables) or 3.6
 *     (full Vapor surface)
 *
 * If you're on plugin-vue v4 the HMR plugin still works for VDOM SFCs but
 * you'll miss Vapor support entirely - Vapor `<script setup vapor>` blocks
 * fall back to the VDOM compiler. Upgrade plugin-vue alongside Vue 3.6.
 *
 * @example
 * // vite.config.ts
 * import { defineConfig } from 'vite'
 * import vue from '@vitejs/plugin-vue'
 * import { vaporChamberHMR } from 'vapor-chamber/vite'
 *
 * export default defineConfig({
 *   plugins: [vue(), vaporChamberHMR()]
 * })
 *
 * @example
 * // src/cart.ts - no HMR code in the app
 * import { getCommandBus } from 'vapor-chamber'
 * // The shared bus: a bus this module created would be a new one on each re-run.
 * const bus = getCommandBus()
 * bus.register('cartAdd', handler)
 * // After an edit: the edited handler replaces the old one on the same bus, with no warning
 */

export type VaporChamberHMROptions = {
  /**
   * Virtual module ID used to share the bus instance across HMR boundaries.
   * Default: 'virtual:vapor-chamber-hmr'
   */
  moduleId?: string;
  /**
   * Enable verbose logging of HMR events.
   * Default: false
   */
  verbose?: boolean;
};

// The global symbol used to persist the bus across HMR updates in the browser.
const HMR_GLOBAL_KEY = '__VAPOR_CHAMBER_BUS__';
// The slot the library reads a hand-supplied Vue namespace from. Duplicated
// from chamber.ts VUE_GLOBAL_KEY rather than imported: this plugin runs in
// Vite's Node process and must not pull the Vue-detection module (and its
// module-load probe) into a build tool. Kept in sync by
// tests/vite-hmr.test.ts, which asserts the emitted module names this key.
const VUE_GLOBAL_KEY = '__VAPOR_CHAMBER_VUE__';
// Track whether the last active component was Vapor or VDOM - used for mode switch detection.
const HMR_MODE_KEY = '__VAPOR_CHAMBER_MODE__';
// Set while a hot update runs: a store replaced in it carries its state, and
// register() does not warn over a handler (applied-remotely.ts HOT_KEY,
// duplicated for the reason above).
// tests/vite-hmr.test.ts and tests/vapor/store-hmr.test.ts name it.
const HMR_HOT_KEY = '__VAPOR_CHAMBER_HOT__';

/**
 * Matches an actual `import`/`export ... from 'vapor-chamber...'` (or a
 * `require`/dynamic `import()` of one) rather than the bare substring
 * 'vapor-chamber' - which also hits comments, string literals and this
 * library's own doc blocks.
 */
const IMPORTS_VAPOR_CHAMBER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"]vapor-chamber(?:\/[^'"]*)?['"]/;

/**
 * vaporChamberHMR - Vite plugin that marks each hot update and keeps the shared bus.
 *
 * Injects a small runtime shim that:
 * 1. Marks each update, from `vite:beforeUpdate` to `vite:afterUpdate`.
 * 2. Stores the shared bus on `globalThis[HMR_GLOBAL_KEY]` when the shim
 *    module is disposed (never at first load: see the shim's own comment).
 * 3. Hands that bus to `setCommandBus()` when the shim module runs again.
 */
export function vaporChamberHMR(options: VaporChamberHMROptions = {}): any {
  const { verbose = false } = options;
  const virtualModuleId = options.moduleId ?? 'virtual:vapor-chamber-hmr';
  const resolvedVirtualModuleId = '\0' + virtualModuleId;
  // Vue-priming companion module - see load() below for why it must exist.
  const primeModuleId = virtualModuleId + '-vue-prime';
  const resolvedPrimeModuleId = '\0' + primeModuleId;

  return {
    name: 'vapor-chamber-hmr',
    enforce: 'pre' as const,
    // Vite's own dev-only mechanism, and strictly stronger than the
    // `process.env.NODE_ENV` check in `transform` below: NODE_ENV can be
    // anything under `--mode staging` or a programmatic build that never sets
    // it, and if that check misses, the shim + virtual module + the
    // `globalThis` bus-persistence keys ship in the production bundle. This
    // one property cannot be fooled - the plugin simply does not run on build.
    apply: 'serve' as const,

    resolveId(id: string) {
      if (id === virtualModuleId) return resolvedVirtualModuleId;
      if (id === primeModuleId) return resolvedPrimeModuleId;
    },

    /**
     * The transform below can only reach an app THROUGH its own source, so an
     * app whose entry script never names the package - every bus call living in
     * SFCs, `main.ts` doing nothing but `createApp(App).mount()` - gets no shim
     * at all, and its bus is rebuilt from scratch on every hot reload - a case
     * no amount of module matching can fix.
     *
     * An HTML entry can, because Vite hands it to us directly. `head-prepend`
     * puts the tag ahead of the app's own module script, and module scripts run
     * in document order, so the shim (and the Vue priming it imports) evaluates
     * first - which is the ordering the whole design already depends on.
     *
     * `__x00__` is Vite's own encoding of the `\0` virtual-module prefix: it is
     * character-for-character what Vite writes when it rewrites this same import
     * inside a module, so this borrows the encoding rather than inventing one.
     *
     * Additive, not a replacement. An app served through Blade or any other
     * backend template never sends its HTML through Vite, so the transform stays
     * the general path. Double injection is free: a virtual module is a
     * singleton in the graph and evaluates once however many importers it has.
     */
    transformIndexHtml() {
      return [{
        tag: 'script',
        attrs: { type: 'module', src: `/@id/__x00__${virtualModuleId}` },
        injectTo: 'head-prepend' as const,
      }];
    },

    async load(id: string) {
      // -- Vue-priming module ----------------------------------------------
      // The HMR shim import is injected at the TOP of every transformed
      // module, so vapor-chamber evaluates before ANY user code. And in the browser the
      // lib's async probe (a `@vite-ignore`-annotated `import('vue')`) is a bare
      // specifier import that always fails without an import map, so without
      // this module Vue/Vapor detection could never succeed in Vite dev and
      // createVaporChamberApp() would throw on every page load. It sets the
      // library's Vue slot from the consumer's own 'vue' BEFORE the shim
      // imports 'vapor-chamber' (its module body runs first in DFS order),
      // so the lib's synchronous probe finds the real Vue module - alias
      // and all. Emitted only when 'vue' resolves, so non-Vue Vite apps
      // using this plugin are unaffected.
      if (id === resolvedPrimeModuleId) {
        const vueResolved = await (this as any).resolve?.('vue');
        if (!vueResolved) return 'export {};';
        // Writes the library-owned slot, not Vue's `__VUE__`. Vue assigns the
        // boolean `true` to `__VUE__` when the first app is created, so a
        // namespace parked there is replaced on mount - and writing Vue's own
        // key means fighting Vue over the value's type for no gain. The
        // library reads its own slot first (chamber.ts VUE_GLOBAL_KEY).
        return `
// vapor-chamber HMR shim - Vue priming (must evaluate before 'vapor-chamber')
import * as __VC_VUE__ from 'vue';
if (!globalThis.${VUE_GLOBAL_KEY} || typeof globalThis.${VUE_GLOBAL_KEY}.ref !== 'function') {
  globalThis.${VUE_GLOBAL_KEY} = __VC_VUE__;
}
export {};
        `.trim();
      }

      if (id !== resolvedVirtualModuleId) return;

      // This module is injected into the app bundle. It marks each update and
      // hands a stored bus back to setCommandBus() when it runs again.
      return `
// vapor-chamber HMR shim - injected by vaporChamberHMR() Vite plugin
import '${primeModuleId}';
import { getCommandBus, setCommandBus, resetCommandBus, isVaporAvailable } from 'vapor-chamber';

const KEY = '${HMR_GLOBAL_KEY}';
const MODE_KEY = '${HMR_MODE_KEY}';

// On first load: mark it and store the mode. The bus is not read here: that
// would create the shared bus before the app's own setCommandBus() and trip
// its replacement warning; dispose() stores the bus before any reload.
if (typeof globalThis[KEY] === 'undefined') {
  globalThis[KEY] = null;
  globalThis[MODE_KEY] = isVaporAvailable() ? 'vapor' : 'vdom';
} else {
  // On HMR reload: restore the preserved bus, once dispose() has stored one
  if (globalThis[KEY]) setCommandBus(globalThis[KEY]);
  // Detect vapor<->vdom mode switch (Vue 3.6.0-beta.10 tracks __vapor state)
  const prevMode = globalThis[MODE_KEY];
  const currMode = isVaporAvailable() ? 'vapor' : 'vdom';
  if (prevMode !== currMode) {
    globalThis[MODE_KEY] = currMode;
    ${verbose ? "console.log('[vapor-chamber] HMR: mode switched from ' + prevMode + ' to ' + currMode + ', bus preserved');" : ''}
  } else {
    ${verbose ? "console.log('[vapor-chamber] HMR: restored bus from previous module');" : ''}
  }
}

// Accept HMR updates for the entire app module tree without full reload
if (import.meta.hot) {
  // Mark the update, from before its modules re-run to after their accept
  // callbacks: a store replaced inside the mark carries its state.
  import.meta.hot.on('vite:beforeUpdate', () => { globalThis['${HMR_HOT_KEY}'] = new WeakMap(); });
  import.meta.hot.on('vite:afterUpdate', () => { globalThis['${HMR_HOT_KEY}'] = undefined; });

  import.meta.hot.accept(() => {
    // Beta.14: clear the per-cycle dedup flag so dispose can run on the next update.
    import.meta.hot.data.__vc_disposed = false;
    ${verbose ? "console.log('[vapor-chamber] HMR: module updated, bus preserved');" : ''}
  });

  // On dispose, persist the current bus and mode for the next module version.
  // Beta.14: guarded to run at most once per HMR cycle (dedupe HMR parent reloads).
  // Wrapped in try/catch so a mid-reload error doesn't leave the module unrecoverable
  // (runtime-vapor: restore hmr context on errors).
  import.meta.hot.dispose((data) => {
    if (data.__vc_disposed) return;
    data.__vc_disposed = true;
    try {
      globalThis[KEY] = getCommandBus();
      globalThis[MODE_KEY] = isVaporAvailable() ? 'vapor' : 'vdom';
    } catch (_) {
      // Preserve whatever was last stored - do not overwrite with a failed read.
    }
    ${verbose ? "console.log('[vapor-chamber] HMR: bus persisted for next reload');" : ''}
  });
}

export { getCommandBus, setCommandBus, resetCommandBus };
      `.trim();
    },

    // Transform: inject the HMR shim into every script module that IMPORTS
    // vapor-chamber (an import match, not a substring one, so a mention in a
    // comment or a string literal does not pull the shim in). A `.vue` file is
    // skipped below. The module graph dedupes the virtual import.
    transform(code: string, id: string) {
      // `apply: 'serve'` above is the real production guard; this stays as a
      // belt-and-braces check for anyone invoking the transform directly.
      if (process.env.NODE_ENV === 'production') return;
      if (!IMPORTS_VAPOR_CHAMBER.test(code)) return;
      if (id.includes('node_modules')) return;
      if (id.includes(resolvedVirtualModuleId)) return;
      // SCRIPTS ONLY. This plugin is `enforce: 'pre'`, so it runs BEFORE
      // @vitejs/plugin-vue and would see raw SFC text, where an import lands
      // outside every block and compiler-sfc discards it without a word
      // (tests/vite-hmr.test.ts runs a real SFC through plugin-vue). The shim
      // reaches the graph through the entry script, and the virtual module is
      // a singleton, so one import anywhere is the whole mechanism.
      if (!id.match(/\.(ts|js|tsx|jsx)$/)) return;

      // Avoid double-injection
      if (code.includes(virtualModuleId)) return;

      // SAME LINE, deliberately, and with no sourcemap.
      //
      // `map: null` means "no mapping information" to Vite, which reads it as
      // identity - so a prepended LINE would silently move every stack frame,
      // breakpoint and overlay location down by one. A hand-built line-shift
      // map is no fix: it can only say "output line N came from source line
      // N-1, column 0", and Vite CHAINS maps, so every downstream map's column
      // detail collapses onto column 0. Measured on examples/apps/vapor-sfc,
      // mappings length:
      //
      //                          src/main.ts     src/CartPanel.vue
      //   vue() alone               92                816
      //   with the shift map        37                165   (columns gone)
      //   with this               101                816   (baseline restored)
      //
      // Injecting on the SAME line moves no line at all, so plain identity is
      // exactly right for every line, and for every column except those on
      // line 1, which shift right by the length of the import. That is a
      // strictly smaller error than the one the shift map was fixing, and it
      // costs neither a map nor a VLQ encoder.
      const injected = `import '${virtualModuleId}';`;
      return { code: `${injected}${code}` };
    },
  };
}

// ---------------------------------------------------------------------------
// vaporChamberWire - build-time Vue wiring for apps that import the root
// ---------------------------------------------------------------------------

export type VaporChamberWireOptions = {
  /**
   * Which static entry wires Vue into the root. `'vue'` (the default) wires
   * the Vue 3.5-safe primitives and the `@vue/reactivity` tracking pair, the
   * same as importing `vapor-chamber/vue`. `'vapor'` wires that plus
   * `createVaporApp`, `defineVaporComponent` and `defineVaporAsyncComponent`,
   * the same as importing `vapor-chamber/vapor` - pick it when the app
   * calls the library's Vapor API (`createVaporChamberApp`, a
   * `defineVapor*` component wrapper). Under it the root's
   * `defineVaporAsyncComponent` is /vapor's, which calls Vue's directly, so
   * Vue's async code is bundled only when the app defines an async component
   * (`__VC_WIRED_VAPOR__`, vapor.ts).
   *
   * The choice is yours on purpose. The plugin does not inspect
   * @vitejs/plugin-vue to guess it: `'vapor'` puts Vue's Vapor app and
   * component helpers in the bundle, which an app that does not call the
   * library's Vapor API should not pay for, and a guess would decide that
   * cost for you.
   */
  entry?: 'vue' | 'vapor';
  /**
   * The build profile, for the library's speed-against-memory trades.
   * `'performance'` (the default) spends memory for speed; `'lean'` spends
   * speed for memory. The plugin defines `__VC_LEAN__` (true for `'lean'`,
   * false otherwise) in a build and under the dev server, so the choice folds
   * at build time and costs nothing per call. An app that defines
   * `__VC_LEAN__` itself keeps its own value.
   *
   * Trades behind it today: `commandState().pending()` keeps up to 256 unread keys' slots
   * per action for reuse (performance) or drops each one when it settles
   * (lean).
   */
  profile?: 'performance' | 'lean';
};

/**
 * Prefix of the virtual "wired root" module. The real root's resolved id is
 * appended, so two copies of the package in one graph (a monorepo, a linked
 * checkout) each get their own wired root instead of sharing a guess.
 */
const WIRED_ROOT_PREFIX = '\0vapor-chamber:wired-root:';

/**
 * vaporChamberWire - make root imports production-correct in a Vite build.
 *
 * The package root must work with no Vue in the tree, so it reaches Vue
 * through a runtime lookup that only Node or an import map resolves, never a
 * bundled page (log 36.F26). An app importing its composables from the root
 * therefore ships them without reactivity, cleanup or the KeepAlive guard -
 * which `warnUnwired()` in chamber.ts reports once at runtime, and which
 * `vapor-chamber/vue` / `vapor-chamber/vapor` fix by being imported instead.
 *
 * This plugin fixes it without changing an import. It resolves the bare
 * `vapor-chamber` specifier - from every importer: scripts, compiled SFCs, the
 * HMR shim - to a virtual module whose whole body is
 *
 *     import 'vapor-chamber/vue';            // or /vapor
 *     export * from '<the real root>';
 *
 * so the static entry's wiring is in the graph wherever the root is, and the
 * real root is reached by its resolved id (`this.resolve(..., { skipSelf })`),
 * which is what keeps the redirect from resolving to itself.
 *
 * THE REDIRECT IS BUILD ONLY, on a measurement. Under the dev server the
 * runtime lookup resolves by itself, so there is nothing to fix - and a
 * redirect there splits the library. With the package installed (so Vite's
 * optimizer pre-bundles it), the wired root's `export *` reaches the
 * pre-bundled root while its `import 'vapor-chamber/vue'` is served
 * unbundled: the optimizer never pre-bundles an import made from a module
 * filed under node_modules, which a virtual module carrying the real root's
 * path is. Two chamber modules, and the wiring lands on the one the app does
 * not use. The two-entry pattern (bus from the root, composables from /vue)
 * stays at one. tests/vite-wire-plugin.test.ts pins both counts on a real dev
 * server.
 *
 * In a build it also defines `__VC_WIRED_BUILD__`: the redirect wires the
 * app, so the root's runtime probe is dead code and folds out, and with it
 * the dynamic `import('vue')` (tests/root-probe-builds.test.ts).
 *
 * In a build and under serve it defines `__VC_LEAN__` from `profile`, so the
 * profile's guard folds in every plugin build, the default included; an app's
 * own define of it is kept (tests/isloading-profile.test.ts).
 *
 * Under serve the plugin does not redirect; it defines `__VC_WIRED__` instead.
 * chamber.ts's DEV probe-path hint reads it and stays quiet, because its
 * advice - import from `vapor-chamber/vue` - is what this plugin already does
 * to the build. The define arrives as a GLOBAL (Vite leaves dependency code
 * untouched in dev; its client env module assigns every define to
 * `globalThis`, and vitest does the same in its test runtime), so it is read
 * wherever those run. It does not reach SSR with the package externalized -
 * measured; Node loads the dist as it is. No `apply` for that reason: Vite
 * drops a plugin before its `config` hook runs, and the dev half lives there.
 * `vaporChamberHMR()` is unchanged and still serve-only; the two compose.
 *
 * Costs nothing in the library (it runs in Vite's process and is never
 * bundled into an app). What it adds to an app is exactly what importing the
 * static entry adds. Pinned by tests/vite-wire-plugin.test.ts, which runs a
 * real Vite build of a root-only consumer with and without it.
 *
 * @example
 * // vite.config.ts
 * import vue from '@vitejs/plugin-vue';
 * import { vaporChamberWire } from 'vapor-chamber/vite';
 *
 * export default defineConfig({
 *   plugins: [vue(), vaporChamberWire({ entry: 'vapor' })],
 * });
 */
export function vaporChamberWire(options: VaporChamberWireOptions = {}): any {
  const wiring = options.entry === 'vapor' ? 'vapor-chamber/vapor' : 'vapor-chamber/vue';
  // Set by `config`, which Vite calls before any resolve hook runs.
  let serve = false;

  return {
    name: 'vapor-chamber-wire',
    enforce: 'pre' as const,

    config(config: { define?: Record<string, unknown> }, env: { command: 'build' | 'serve' }) {
      serve = env.command === 'serve';
      // A build is wired by the redirect below, so the root's runtime probe
      // folds away (chamber.ts, __VC_WIRED_BUILD__).
      const define: Record<string, string> = serve ? { __VC_WIRED__: 'true' } : { __VC_WIRED_BUILD__: 'true' };
      // Wired for /vapor, the root's async wrapper is /vapor's (load below), so
      // /vapor seeds no registry entry for it (vapor.ts, decision 6).
      if (!serve && options.entry === 'vapor') define.__VC_WIRED_VAPOR__ = 'true';
      // The profile, unless the app defines it: Vite merges this result into
      // the user's config, so an emitted key would replace the app's own.
      if (config.define?.__VC_LEAN__ === undefined) define.__VC_LEAN__ = options.profile === 'lean' ? 'true' : 'false';
      return { define };
    },

    async resolveId(this: any, id: string, importer: string | undefined) {
      if (serve || id !== 'vapor-chamber') return;
      const real = await this.resolve(id, importer, { skipSelf: true });
      // Unresolvable, or the consumer made the package external (a library
      // build): leave it alone - there is no graph here to wire into.
      if (!real || real.external) return;
      return WIRED_ROOT_PREFIX + real.id;
    },

    load(id: string) {
      if (!id.startsWith(WIRED_ROOT_PREFIX)) return;
      const real = id.slice(WIRED_ROOT_PREFIX.length);
      // Under 'vapor' the root's `defineVaporAsyncComponent` is /vapor's, which
      // calls Vue's directly; an explicit export beats the `export *`.
      const own = options.entry === 'vapor' ? `export { defineVaporAsyncComponent } from '${wiring}';\n` : '';
      return `import '${wiring}';\n${own}export * from ${JSON.stringify(real)};\n`;
    },
  };
}

// ---------------------------------------------------------------------------
// vaporChamberTest - the Vitest plugin
// ---------------------------------------------------------------------------

export type VaporChamberTestOptions = {
  /**
   * The shared-bus lifecycle `vapor-chamber/vitest` runs before each test.
   * `exclude` lists test files, as globs relative to the project root (`*`,
   * `**` and `?`), that it leaves alone: a file asserting the library's own
   * one-shot Vue detection from a clean start needs nothing to have imported
   * the library first.
   */
  sharedBus?: { exclude?: string[] };
  /**
   * The island project: files named `*.island.test.*` / `*.island.spec.*`, or
   * under `test/islands/` or `tests/islands/`, run in a project of their own
   * with a DOM environment, and the other files keep the project they had. It
   * inherits the rest of your config - aliases, setup files, plugins - which
   * is Vitest 5's default for projects. `false` injects nothing.
   * Default environment: 'happy-dom'.
   */
  islands?: false | { environment?: string };
};

/** The setup file, by package specifier: Vitest resolves setupFiles as paths from the root, never through plugins. */
const TEST_SETUP = 'vapor-chamber/vitest';
// The key the setup file reads with inject(). Duplicated in src/vitest.ts;
// tests/vitest-plugin.test.ts keeps the two equal.
const TEST_PROVIDED = 'vaporChamber';
/** Name of the injected project, which is also how the plugin recognises it when the project inherits it. */
const ISLAND_PROJECT = 'vapor-chamber-islands';
const ISLAND_INCLUDE = ['**/*.island.{test,spec}.*', '{test,tests}/islands/**'];
/** The Vitest majors this release was verified against. */
const VITEST_MAJORS = ['5'];
// The test:unexpected:version diagnostic, as src/vitest-pure.ts's VcTestError
// would print it. Duplicated for the same reason as TEST_PROVIDED, and kept
// equal by the same test file.
const vitestMajorWarning = (version: string) =>
  '[vapor-chamber/vitest] test:unexpected:version: vapor-chamber/vitest was released against Vitest 5 and is running ' +
  `on a major it does not know (Vitest ${version})\n  fix: nothing if the suite passes; report the break if it does not\n` +
  '  docs: https://github.com/lucianofedericopereira/vapor-chamber/blob/main/docs/api/vitest-pure.md#vctestdiagnostic';

// ---------------------------------------------------------------------------
// The vc-vitest-plugin line: vapor-chamber's mark on top of a run
// ---------------------------------------------------------------------------

/** Built-in reporters that print Vitest's own banner (its BaseReporter family). The line shows only beside that banner. */
const BANNER_REPORTERS = ['default', 'minimal', 'agent', 'verbose', 'dot', 'tree'];
// Vue's brand colors, 24-bit and as the nearest xterm-256 index (nearest by
// RGB distance over the 6x6x6 cube and the gray ramp): green #42B883, slate #35495E.
const VUE_GREEN = { rgb: '66;184;131', xterm: '72' };
const VUE_SLATE = { rgb: '53;73;94', xterm: '239' };
// Vitest instances that already printed it: once per run, whatever the number
// of projects, and whether one plugin instance or several (the island project
// re-reads the config file) see the run.
const branded = new WeakSet<object>();

/**
 * The line, colored when Vitest colors its own output. The rules are those of
 * tinyrainbow, Vitest's color library, read from the environment:
 * NO_COLOR wins; else FORCE_COLOR, CI, or a terminal that is not dumb (unless
 * FORCE_TTY=false). 24-bit where COLORTERM says so, xterm-256 otherwise.
 * The mark `\\//` is Vue's nested V: green outside, white inside, on slate.
 */
function brandLine(): string {
  const env = process.env;
  const on = !('NO_COLOR' in env) && ('FORCE_COLOR' in env || 'CI' in env || (env.FORCE_TTY !== 'false' && env.TERM !== 'dumb'));
  if (!on) return ' \\\\//  powered by vc-vitest-plugin';
  const deep = env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit';
  const fg = (c: typeof VUE_GREEN) => `\x1b[${deep ? `38;2;${c.rgb}` : `38;5;${c.xterm}`}m`;
  const bg = (c: typeof VUE_SLATE) => `\x1b[${deep ? `48;2;${c.rgb}` : `48;5;${c.xterm}`}m`;
  const green = fg(VUE_GREEN);
  const badge = `${bg(VUE_SLATE)}\x1b[1m ${green}\\\x1b[97m\\/${green}/ \x1b[0m`;
  return `${badge} \x1b[2mpowered by\x1b[22m ${green}\x1b[1mvc-vitest-plugin\x1b[0m`;
}

/** A root-relative glob as a RegExp source matching the absolute path Vitest gives a test file. */
function globToSource(root: string, glob: string): string {
  const escapeRegExp = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escapeRegExp(glob).replace(/\*\*\/|\*\*|\*|\?/g, (t) => (t === '**/' ? '(?:.*/)?' : t === '**' ? '.*' : t === '*' ? '[^/]*' : '[^/]'));
  return `^${escapeRegExp(root.replace(/\/$/, ''))}/${body}$`;
}

/**
 * vaporChamberTest - `vapor-chamber/vitest` with configuration.
 *
 * The setup file alone (`setupFiles: ['vapor-chamber/vitest']`) is the whole
 * integration for most suites. The plugin adds what needs config:
 *
 * - it puts that setup file FIRST in `test.setupFiles`, once, keeping yours - a
 *   string is kept too, where Vite's own merge would have left ours last;
 * - `sharedBus.exclude`, handed to the setup file with `provide`;
 * - the island project (see `islands`);
 * - a one-time warning, `test:unexpected:version`, on a Vitest major this release
 *   does not know. A warning, never a failure.
 * - one line on top of a run, `\\//  powered by vc-vitest-plugin`, in Vue's
 *   green and slate where the terminal has colors: on stderr, once per run,
 *   and only beside Vitest's own banner (not with json, junit or tap alone).
 *
 * The public type stays structural and names no `vitest` module, like the two
 * plugins above: this declaration file is what every `vapor-chamber/vite` user
 * loads, most of them without Vitest.
 *
 * @example
 * // vitest.config.ts
 * import { defineConfig } from 'vitest/config';
 * import { vaporChamberTest } from 'vapor-chamber/vite';
 *
 * export default defineConfig({
 *   plugins: [vaporChamberTest({ sharedBus: { exclude: ['tests/vue-detection.test.ts'] } })],
 * });
 */
export function vaporChamberTest(options: VaporChamberTestOptions = {}): any {
  const exclude = options.sharedBus?.exclude ?? [];
  const islands = options.islands;
  let warned = false;

  return {
    name: 'vapor-chamber-test',

    config(config: {
      test?: { setupFiles?: string | string[]; name?: string; include?: string[]; benchmark?: { include?: string[] } };
    }) {
      const test = (config.test ??= {});
      const theirs = test.setupFiles === undefined ? [] : ([] as string[]).concat(test.setupFiles);
      test.setupFiles = [TEST_SETUP, ...theirs.filter((file) => file !== TEST_SETUP)];
      // The island project inherits the declaring config file, and Vitest merges
      // a project's options into it with Vite's merge, which EXTENDS arrays: a
      // suite with its own `include` ran every test file twice, once in the DOM
      // environment (measured on this repository: 348 file runs for 174, and 5
      // Node-arm tests failed). This hook runs inside that project too, so it
      // replaces the include there.
      // Benchmark files have their own include, inherited the same way, and
      // `vitest bench` would run each one again in this project: measured on this
      // repository, tests/perf.bench.ts twice and the CI bench job 89s -> 179s.
      // The island project runs no benchmarks; emptying the include is how.
      if (test.name === ISLAND_PROJECT) {
        test.include = [...ISLAND_INCLUDE];
        test.benchmark = { ...test.benchmark, include: [] };
      }
    },

    async configureVitest({ vitest, project, injectTestProjects }: any) {
      // configureVitest runs before Vitest creates its reporters, so this is the
      // first line of the run. On stderr: a JSON report or `vitest list --json`
      // written to stdout stays parseable.
      if (!branded.has(vitest) && vitest.config.reporters.some((r: unknown) => Array.isArray(r) && BANNER_REPORTERS.includes(r[0]))) {
        branded.add(vitest);
        vitest.logger.error(brandLine());
      }
      if (!warned && !VITEST_MAJORS.includes(String(vitest.version).split('.')[0])) {
        warned = true;
        vitest.logger.warn(vitestMajorWarning(vitest.version));
      }
      project.provide(TEST_PROVIDED, { exclude: exclude.map((glob) => globToSource(project.config.root, glob)) });

      if (islands === false || project.name === ISLAND_PROJECT) return;
      // A new array, not a push: the injected project's resolved `exclude` is
      // this same array object, so pushing excluded every island file from the
      // island project too (measured: it ran none).
      project.config.exclude = [...project.config.exclude, ...ISLAND_INCLUDE];
      await injectTestProjects({
        test: { name: ISLAND_PROJECT, include: [...ISLAND_INCLUDE], environment: islands?.environment ?? 'happy-dom' },
      });
    },
  };
}
