/**
 * vapor-chamber-router - blade rows as ordinary components.
 *
 * A blade record's fetched HTML is wrapped into a throwaway component whose
 * lifecycle owns the swap: mounted -> innerHTML + hydrate(el); before unmount
 * -> dehydrate(el) + clear. The outlet renders it like any other component.
 * Hooks are the app's island conventions, injected via router options.
 * On a page that enforces Trusted Types the HTML goes through the app's
 * `htmlPolicy`, and the clear uses no string sink (Vue 3.6.0-rc.19 cycle,
 * log 36.F62).
 */

import { defineComponent, h, onBeforeUnmount, onMounted, shallowRef } from 'vue';

export type BladeHooks = {
  hydrate?: (el: Element) => unknown;
  dehydrate?: (el: Element) => unknown;
  /** A Trusted Types policy (`trustedTypes.createPolicy(...)`) the HTML goes through before it is inserted. */
  htmlPolicy?: HtmlPolicy;
};

/**
 * What a page that enforces Trusted Types (`require-trusted-types-for
 * 'script'`) needs to insert server HTML: a policy the app created, whose
 * `createHTML` checks or sanitizes it. Under that header a plain string
 * assigned to `innerHTML` or parsed by `DOMParser` throws (measured in
 * Chromium); this library makes no policy of its own, which would let any
 * fetched HTML through unchecked.
 */
export type HtmlPolicy = { createHTML(html: string): unknown };

export function makeBladeComponent(html: string, hooks: BladeHooks) {
  return defineComponent({
    name: 'VcrBlade',
    setup() {
      // shallowRef, like every other reactive cell in this package: the value
      // is replaced wholesale and never mutated field-by-field, so there is
      // nothing for a deep proxy to earn. It matters more than usual here -
      // the value is a DOM element, which has no business being reactive at
      // all. (`ref()` would leave it unproxied anyway, since elements are not
      // an observable type, but relying on that is an accident, not a rule.)
      const el = shallowRef<HTMLElement | null>(null);
      // Vue binds the template ref before `onMounted` and clears it only after
      // `onBeforeUnmount`, and the render function returns the ref'd div
      // unconditionally, so both hooks read an element (measured 4/4). An
      // assertion, not a guard: a broken invariant throws here instead of
      // skipping the hydrate without a word. tests/router/blade-loaders.test.ts.
      onMounted(() => {
        const node = el.value as HTMLElement;
        node.innerHTML = (hooks.htmlPolicy ? hooks.htmlPolicy.createHTML(html) : html) as string;
        hooks.hydrate?.(node);
      });
      onBeforeUnmount(() => {
        const node = el.value as HTMLElement;
        hooks.dehydrate?.(node);
        // Not `innerHTML = ''`: under Trusted Types that is a string sink too.
        node.replaceChildren();
      });
      return () => h('div', { 'data-vcr-blade': '', ref: el });
    },
  });
}
