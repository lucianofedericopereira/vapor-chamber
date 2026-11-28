/**
 * Helper for `vapor-subpath-wiring.test.ts` - NOT a test file (the vapor
 * project only collects `*.test.ts`).
 *
 * Observes the KeepAlive guard at MODULE-EVALUATION time, for the reason
 * `vapor-subpath-at-module-scope.ts` gives: `src/vapor.ts`'s body has run its
 * `configureVue()` call before the line below, and the runtime probe's dynamic
 * `import()` cannot have settled. So what the guard does here comes from the
 * static wiring alone: `useInstanceInfo` must arrive through `/vapor`.
 */

import { createVaporApp } from 'vue';
import '../../src/vapor';
import { tryKeepAliveHooks } from '../../src/chamber';

const warned: string[] = [];
const original = console.warn;
console.warn = (...a: unknown[]) => {
  warned.push(String(a[0]));
};
try {
  createVaporApp({}).runWithContext(() =>
    tryKeepAliveHooks(
      () => {},
      () => {},
    ),
  );
} finally {
  console.warn = original;
}

/** Vue's warnings for a lifecycle hook called with no component, raised by the guard inside runWithContext. */
export const hookWarningsAtModuleScope: string[] = warned.filter((w) => /on(De)?[Aa]ctivated is called when there is no active component instance/.test(w));
