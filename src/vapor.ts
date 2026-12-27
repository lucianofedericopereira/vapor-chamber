/**
 * vapor-chamber/vapor - the entry for Vue 3.6 apps that call the library's
 * Vapor API (`createVaporChamberApp`, the `defineVapor*` component wrappers,
 * `getVaporInteropPlugin`). Any other Vue app, Vapor included, takes
 * `vapor-chamber/vue`.
 *
 * Import from HERE and Vapor wiring stops being something you can forget or get
 * subtly wrong. No `configureVue()` call, no probe to lose a race with, no list
 * of names to keep in sync: this module imports Vue's Vapor APIs statically, so
 * the consumer's bundler resolves them at build time and they reach the registry
 * the moment the module is evaluated.
 *
 * @example
 * import { createVaporChamberApp } from 'vapor-chamber/vapor';
 * import App from './App.vue';
 *
 * createVaporChamberApp(App).mount('#app');
 *
 * WHY THIS EXISTS - and why it is a THIRD entry rather than part of
 * `vapor-chamber/vue`. That module is scoped, deliberately, to the surface that
 * exists on Vue **3.5**, which the peer range still supports. The Vapor names
 * below do not exist there, and importing a missing name is a link error, not a
 * soft failure - so a 3.5 consumer importing `vapor-chamber/vue` must not be
 * made to resolve them. Splitting them out is what lets both audiences have a
 * static entry. `src/vue.ts`'s SCOPE note puts Vapor wiring in a 3.6-only
 * subpath; this is that subpath. It is also where a development build wires
 * `useInstanceInfo` (Vue 3.6.0-rc.17+) for the KeepAlive guard; a production
 * build folds that call away and is the bytes it was (log 36.F60.4).
 *
 * WHAT IT FIXES, concretely. The package root reaches Vue through a runtime
 * probe - a bare dynamic `import()` of a specifier held in a variable - because
 * the root must survive with no Vue in the tree at all. That probe answers
 * correctly under a dev server and **cannot resolve in a production bundle**,
 * where a bare specifier has nothing to resolve against and the rejection is
 * swallowed. Two failures follow:
 *
 *   1. Vapor detection comes up empty, so `createVaporChamberApp()` throws
 *      "Vue 3.6+ with Vapor mode required. No Vue detected." on a page with
 *      Vapor bundled into it. Pinned by
 *      `tests/vapor-sfc-prod-detection.test.ts`.
 *   2. Registry entries the probe would have supplied are simply absent, and
 *      guards that depend on them go quietly inert - a missing
 *      `hasInjectionContext` disables the KeepAlive guard in
 *      `useCommandHistory` / `useCommandError`. Pinned by
 *      `tests/vue-subpath-wiring-fixture.test.ts`.
 *
 * Both are dev-correct / prod-broken, which is the worst shape a defect can
 * have. A static entry removes the class rather than the instances.
 *
 * COST: none beyond what you already ship. `vue` is external, so these resolve
 * to the copy already in the consumer's graph - never a second reactivity
 * instance. Named imports, not `import * as Vue`: a namespace object forces the
 * bundler to retain every Vue export (measured at 3x bundle size on the
 * vapor-sfc example, v1.18.0).
 *
 * SUPERSET: re-exports everything `vapor-chamber/vue` does. Importing this
 * module runs that one's wiring too - the 3.5-safe primitives and the
 * `@vue/reactivity` tracking pair that keeps `untracked()` from degrading to a
 * pass-through once built. That includes the root's framework-agnostic surface
 * (`createCommandBus`, `getCommandBus` / `setCommandBus`, plugins, transports),
 * which `/vue` re-exports, so such an app imports this one entry:
 *
 * ```ts
 * import { createCommandBus, setCommandBus, createVaporChamberApp, useCommand } from 'vapor-chamber/vapor';
 * ```
 *
 * The root still carries that surface for apps with no Vue in the tree.
 */

import {
  createVaporApp as vueCreateVaporApp,
  defineVaporAsyncComponent as vueDefineVaporAsyncComponent,
  defineVaporComponent as vueDefineVaporComponent,
  useInstanceInfo as vueUseInstanceInfo,
} from 'vue';
import type { App, Directive, ShallowRef, VaporComponent, VaporDirective } from 'vue';
import { configureVue } from './chamber.js';
import { DEV } from './dev.js';
import { createVaporChamberApp as vaporApp } from './chamber-vapor.js';

// Types only: the backing wired at import (`./vue`, `shallowRef`) makes every
// signal a ShallowRef at run time, so it is typed as one, and a template
// unwraps a signal, `pending()` or `anyPending` with no cast.
// tests/vapor-signal-types.test-d.ts.
declare module './signal' {
  interface Signal<T> extends ShallowRef<T> {}
}

/**
 * `true` in a Vite build wired by `vaporChamberWire({ entry: 'vapor' })`
 * (decision 6). That plugin's wired root exports this module's
 * {@link defineVaporAsyncComponent} by name, so the root's wrapper never runs
 * there and the registry needs no seed of Vue's: the seed below sits in a
 * condition on this flag, and Vue's async code stays out of an app that never
 * defines an async component. Undefined in every other build, which keeps the
 * seed. A condition around the value, never an early return (chamber.ts,
 * `__VC_WIRED_BUILD__`).
 */
declare const __VC_WIRED_VAPOR__: boolean | undefined;

// Evaluated on import - this IS the wiring, and it is why `./dist/vapor.js` is
// listed in package.json#sideEffects: without that a bundler could hoist the
// re-exports below and skip this body entirely.
//
// `configureVue` MERGES - every assignment in `applyVueModule` is
// `typeof`-guarded - so this call adds the Vapor entries without disturbing the
// 3.5-safe ones `./vue` sets, in either evaluation order.
//
// WIRED SET - three of the five Vapor names `applyVueModule` reads, and the
// omissions are measured rather than accidental. A static import is retained by
// the consumer's bundler whether or not their app ever calls it, so "wire
// everything" is not free: it is paid by every consumer, including the ones who
// use none of it. Measured on the vapor-sfc example for v1.18.0 (raw / gzip kB of the app
// bundle), each row adding one name to the row above:
//
//   createVaporApp                      80.23 / 29.01   <- hand-wired minimum
//   + defineVaporComponent              80.26 / 29.03   +0.03
//   + defineVaporAsyncComponent         82.07 / 29.75   +1.84
//   + defineVaporCustomElement          89.44 / 31.98   +9.21
//   + vaporInteropPlugin               158.50 / 56.64   +78.27  (~2x the app)
//
// So the three wired here cost **+1.84 KB raw / +0.74 KB gzip** over wiring
// `createVaporApp` alone by hand - the price of zero-config for an ordinary
// Vapor SFC app, and small enough to be worth it.
//
// The two omitted are dominated by machinery their audience opts into:
// `defineVaporCustomElement` pulls the custom-element runtime, and
// `vaporInteropPlugin` pulls the whole VDOM interop renderer - 69 KB on its
// own, which would nearly double a pure-Vapor bundle to buy a feature that
// audience does not use. This is the same audience axis the IIFE variants
// already split on (core / elements / full).
//
// **If you use either, wire it yourself - one line, and it composes because
// `configureVue` merges:**
//
// ```ts
// import { defineVaporCustomElement, vaporInteropPlugin } from 'vue';
// import { configureVue } from 'vapor-chamber/vapor';
// configureVue({ defineVaporCustomElement, vaporInteropPlugin });
// ```
//
// Without that, this library's `defineVaporCustomElement()` /
// `getVaporInteropPlugin()` wrappers return `null` - their documented
// Vue-is-absent path. That is the one sharp edge of this entry, and it is why
// the block above exists instead of a shorter comment.
configureVue({
  createVaporApp: vueCreateVaporApp,
  defineVaporComponent: vueDefineVaporComponent,
  // Not seeded in a build wired for /vapor (see __VC_WIRED_VAPOR__): there the
  // root's name is this module's wrapper below. `configureVue` skips an
  // undefined entry.
  defineVaporAsyncComponent: typeof __VC_WIRED_VAPOR__ !== 'undefined' && __VC_WIRED_VAPOR__ ? undefined : vueDefineVaporAsyncComponent,
});

// Development only: `useInstanceInfo` (Vue 3.6.0-rc.17+, so here and not in
// `./vue`, where it is a link error on 3.5) lets the KeepAlive guard tell a
// setup from `app.runWithContext()` (chamber.ts, applyVueModule). Its own call
// behind `DEV` (src/dev.ts), so a production build folds the whole statement
// and drops the import: a production `/vapor` app is the bytes it was
// (log 36.F60.4).
if (DEV) {
  configureVue({ useInstanceInfo: vueUseInstanceInfo });
}

// Re-exporting `./vue` is also what EVALUATES it, which is the point: one
// import specifier wires both halves. Its surface is the Vue-dependent
// composables plus `configureVue` / `enableVueReactivity` / `signal` /
// `untracked`.
export * from './vue.js';

/**
 * A Vapor app: Vue's `App` whose `directive()` also takes a Vapor directive,
 * `(el, value, argument, modifiers) => cleanup`. Vue's own `App.directive`
 * takes the vDOM shape only (rc.12), so `createVaporApp(App).directive(
 * 'vc-command', vcCommandVapor)` fails the type check. A Vapor app runs a
 * function directive and skips an object one. Extending the interface keeps
 * `this` the Vapor app after `use()`. tests/vapor-app-types.test.ts.
 */
export interface VaporChamberApp extends App<ParentNode> {
  directive(name: string, directive: VaporDirective): this;
  directive<HostElement = any, Value = any, Modifiers extends string = string, Arg = any>(name: string): Directive<HostElement, Value, Modifiers, Arg> | undefined;
  directive<HostElement = any, Value = any, Modifiers extends string = string, Arg = any>(name: string, directive: Directive<HostElement, Value, Modifiers, Arg>): this;
}

/**
 * createVaporChamberApp - Vue's `createVaporApp`, typed as a
 * {@link VaporChamberApp}, so the Vapor directives register app-wide.
 * `rootProps` are plain values, as `createApp()` takes them (Vue 3.6.0-rc.21):
 * a function under any key, `on*` included, arrives as the function itself,
 * never invoked as a getter. For reactive root props, wrap the root component.
 *
 * @example
 * import { createVaporChamberApp } from 'vapor-chamber/vapor';
 * import { vcCommandVapor } from 'vapor-chamber/directives';
 * createVaporChamberApp(App).directive('vc-command', vcCommandVapor).mount('#app');
 */
export const createVaporChamberApp = vaporApp as (rootComponent: VaporComponent, rootProps?: Record<string, unknown>) => VaporChamberApp;

// The Vapor surface. These are this library's wrappers - the same functions the
// root exports, not copies, so a mixed codebase cannot end up with two
// registries. Their `null`-returning path is unreachable for anyone importing
// through this module, since the registry is seeded above before any of them
// can be called. `createVaporChamberApp` above is the one the root does not
// export: only here can it carry Vue's types.
export {
  getVaporInteropPlugin,
  defineVaporCommand,
  defineVaporCustomElement,
  defineVaporComponent,
  useVaporAsyncCommand,
} from './chamber-vapor.js';

/**
 * defineVaporAsyncComponent - define an async Vapor component for lazy loading.
 *
 * This entry's own wrapper, the one exception to the list above: it calls
 * Vue's function directly, so it reads no registry and never returns null.
 * Under `vaporChamberWire({ entry: 'vapor' })` the root exports this one too
 * (decision 6); everywhere else the root's wrapper reads the registry this
 * module seeds. Same contract as the root's: see `chamber-vapor.ts`.
 *
 * @example
 * import { defineVaporAsyncComponent } from 'vapor-chamber/vapor';
 * const AsyncPanel = defineVaporAsyncComponent(() => import('./Panel.vue'));
 */
export function defineVaporAsyncComponent<T = any>(loader: (() => Promise<unknown>) | object): T {
  return vueDefineVaporAsyncComponent(loader as never) as T;
}
