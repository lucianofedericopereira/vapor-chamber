/**
 * Vue's `useId()` for code that never imports Vue: a slot `configureVue` fills
 * (chamber.ts, applyVueModule) and a reader calls. Inside a component's setup
 * it answers the component's id, the same on the server and on the client's
 * first render; anywhere else, or with no Vue wired, `undefined`, and the
 * caller keeps its own scheme. `src/form.ts` builds its DOM ids from it, so a
 * server that renders many requests gives each page the ids the client
 * hydrates with (tests/form-ids-ssr.test.ts).
 *
 * The setup test is the KeepAlive guard's (`hasInjectionContext()`, confirmed
 * by `useInstanceInfo()` in development): `useId()` outside a component warns,
 * and `hasInjectionContext()` alone is also true in `app.runWithContext()`.
 * Kept apart from chamber.ts so a form costs no Vue wiring code.
 */

let _inSetup: (() => boolean) | null = null;
let _useId: (() => string | undefined) | null = null;

/** @internal Wired by configureVue: the setup test and Vue's useId. */
export function _wireComponentId(inSetup: () => boolean, useId: () => string | undefined): void {
  _inSetup = inSetup;
  _useId = useId;
}

/** @internal The current component's `useId()`, or `undefined` outside a setup or without Vue. */
export function _componentId(): string | undefined {
  return _useId !== null && _inSetup!() ? _useId() : undefined;
}
