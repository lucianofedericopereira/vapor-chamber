// @vitest-environment happy-dom
/**
 * `defineWidget(tag, component, { when })` and `emitDOMEvent` from src/widget.ts, on Vue's own `defineVaporCustomElement` handed over as an app does.
 * Why: a widget defined too early costs page load, one defined too late or twice never renders or throws, and a failed loader must be reported rather than leave a dead tag.
 * Shows: false and nothing defined without Vapor or custom elements; `load` defines at once; `idle` defines after idle (requestIdleCallback where present, else a short timer); a loader is imported only when the tag is defined, and a module without a default is the component; racing loaders define once; a failed loader is reported; `visible` defines at once with no element on the page, else on intersection through one shared observer (driven by hand here); other options reach `defineVaporCustomElement`; a defined tag is left alone; `emitDOMEvent` reaches a document listener.
 * See: tests/browser/widget-visible.browser.test.ts (a real IntersectionObserver), tests/vue-bundler-vapor-exports.test.ts
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { configureVue } from '../src/chamber';
import { defineWidget, emitDOMEvent } from '../src/widget';

// The with-Vapor build, as the default project's fixtures load it (tests/directive-empty-action.test.ts).
const WITH_VAPOR = 'vue/dist/vue.runtime-with-vapor.esm-browser.js';
let vapor: { defineVaporCustomElement: unknown };
beforeAll(async () => { vapor = await import(/* @vite-ignore */ WITH_VAPOR); });

const hosts: Element[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const counter = (label: string) => ({
  setup() {
    const span = document.createElement('span');
    span.textContent = label;
    return span;
  },
});

function place(html: string): Element {
  const box = document.createElement('div');
  box.innerHTML = html;
  document.body.append(box);
  hosts.push(box);
  return box.firstElementChild as Element;
}

describe('with no Vapor, or no custom elements', () => {
  it('answers false and defines nothing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect([defineWidget('vc-ws-none', counter('x')), customElements.get('vc-ws-none')]).toEqual([false, undefined]);
    vi.stubGlobal('customElements', undefined);
    expect(defineWidget('vc-ws-none', counter('x'))).toBe(false);
  });
});

describe('defineWidget({ when })', () => {
  it('load (the default) defines the tag at once', () => {
    // An app on a page wires the custom-element runtime itself (src/vapor.ts's note).
    configureVue({ defineVaporCustomElement: vapor.defineVaporCustomElement });
    expect(defineWidget('vc-ws-load', counter('now'))).toBe(true);
    expect(customElements.get('vc-ws-load')).toBeDefined();
  });

  it('idle defines it once the browser is idle, not before', async () => {
    vi.useFakeTimers();
    expect(defineWidget('vc-ws-idle', counter('later'), { when: 'idle' })).toBe(true);
    const before = customElements.get('vc-ws-idle');
    await vi.advanceTimersByTimeAsync(5);
    expect({ before, after: customElements.get('vc-ws-idle') !== undefined }).toEqual({ before: undefined, after: true });
  });

  it('idle uses requestIdleCallback where the browser has it', () => {
    const queued: Array<() => void> = [];
    vi.stubGlobal('requestIdleCallback', (fn: () => void) => { queued.push(fn); return 1; });
    defineWidget('vc-ws-ric', counter('ric'), { when: 'idle' });
    const before = customElements.get('vc-ws-ric');
    for (const fn of queued) fn();
    expect({ before, after: customElements.get('vc-ws-ric') !== undefined }).toEqual({ before: undefined, after: true });
  });

  it('a loader is imported only when the tag is defined; a module with no default is the component', async () => {
    const loader = vi.fn(async () => ({ default: counter('loaded') }));
    vi.useFakeTimers();
    defineWidget('vc-ws-loader', loader, { when: 'idle' });
    const called = loader.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5);
    defineWidget('vc-ws-bare-module', async () => counter('bare'));
    await vi.advanceTimersByTimeAsync(1);
    expect({ called, after: loader.mock.calls.length, defined: customElements.get('vc-ws-loader') !== undefined, bare: customElements.get('vc-ws-bare-module') !== undefined })
      .toEqual({ called: 0, after: 1, defined: true, bare: true });
  });

  it('two loaders racing for one tag define it once', async () => {
    const define = vi.spyOn(customElements, 'define');
    defineWidget('vc-ws-race', async () => ({ default: counter('one') }));
    defineWidget('vc-ws-race', async () => ({ default: counter('two') }));
    await new Promise((r) => setTimeout(r, 0));
    expect(define.mock.calls.filter((c) => c[0] === 'vc-ws-race').length).toBe(1);
  });

  it('a loader that fails is reported and defines nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    defineWidget('vc-ws-broken', async () => { throw new Error('404'); });
    await new Promise((r) => setTimeout(r, 0));
    expect({ defined: customElements.get('vc-ws-broken'), reported: error.mock.calls.length }).toEqual({ defined: undefined, reported: 1 });
  });

  it('visible with no element on the page defines at once', () => {
    defineWidget('vc-ws-absent', counter('x'), { when: 'visible' });
    expect(customElements.get('vc-ws-absent')).toBeDefined();
  });

  it('visible waits for an intersection, one observer for every widget', () => {
    const observers: Array<{ cb: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void; watched: Element[] }> = [];
    vi.stubGlobal('IntersectionObserver', class {
      watched: Element[] = [];
      constructor(public cb: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void) { observers.push(this); }
      observe(el: Element) { this.watched.push(el); }
      unobserve(el: Element) { this.watched = this.watched.filter((w) => w !== el); }
    });
    const a = place('<vc-ws-seen-a></vc-ws-seen-a>');
    const b = place('<vc-ws-seen-b></vc-ws-seen-b>');
    defineWidget('vc-ws-seen-a', counter('a'), { when: 'visible' });
    defineWidget('vc-ws-seen-b', counter('b'), { when: 'visible' });
    const io = observers[0];
    io.cb([{ isIntersecting: false, target: a }]);
    const notYet = customElements.get('vc-ws-seen-a');
    io.cb([{ isIntersecting: true, target: a }]);
    expect({ observers: observers.length, notYet, a: customElements.get('vc-ws-seen-a') !== undefined, b: customElements.get('vc-ws-seen-b'), watched: io.watched })
      .toEqual({ observers: 1, notYet: undefined, a: true, b: undefined, watched: [b] });
  });

  // An element taken off the page before it ever showed (a Turbo or htmx
  // swap, a closed panel) must not be held by the module, with its widget's
  // loader, for the life of the page (log 36.F63, the bindings reading F9).
  // The observer here holds its targets weakly, as Blink's does, so what is
  // left is the module's own hold. A fresh module: the shared observer of the
  // test above holds its targets.
  for (const watched of [true, false]) {
    it(watched ? 'visible: an element removed before it showed is not held' : 'control: a removed element nobody watches is collected here', async () => {
      const { setFlagsFromString } = await import('node:v8');
      const { runInNewContext } = await import('node:vm');
      setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      vi.stubGlobal('IntersectionObserver', class {
        watched: Array<WeakRef<Element>> = [];
        observe(el: Element) { this.watched.push(new WeakRef(el)); }
        unobserve() {}
      });
      vi.resetModules();
      const fresh = await import('../src/widget');
      const { configureVue: wire } = await import('../src/chamber');
      wire({ defineVaporCustomElement: vapor.defineVaporCustomElement });
      let el: Element | null = place('<vc-ws-gone></vc-ws-gone>');
      const ref = new WeakRef(el);
      if (watched) fresh.defineWidget('vc-ws-gone', () => Promise.resolve(counter('gone')), { when: 'visible' });
      el.parentElement!.remove();
      hosts.length = 0;
      el = null;
      for (let i = 0; i < 10 && ref.deref() !== undefined; i++) {
        await new Promise((r) => setTimeout(r, 0));
        gc();
      }
      expect([ref.deref() === undefined, customElements.get('vc-ws-gone')]).toEqual([true, undefined]);
    });
  }

  it('the other options reach defineVaporCustomElement: shadowRoot false renders in the light DOM', () => {
    defineWidget('vc-ws-light', counter('light'), { shadowRoot: false });
    const el = place('<vc-ws-light></vc-ws-light>');
    expect({ shadow: el.shadowRoot, text: el.textContent }).toEqual({ shadow: null, text: 'light' });
  });

  it('a tag already defined is left alone and answers true', () => {
    defineWidget('vc-ws-twice', counter('first'));
    const first = customElements.get('vc-ws-twice');
    expect([defineWidget('vc-ws-twice', counter('second')), customElements.get('vc-ws-twice') === first]).toEqual([true, true]);
  });

  it('emitDOMEvent reaches a listener on the document', () => {
    const el = place('<div></div>');
    const heard: unknown[] = [];
    const listen = (e: Event) => heard.push((e as CustomEvent).detail);
    document.addEventListener('cart-added', listen);
    emitDOMEvent(el, 'cart-added', { sku: 'X' });
    document.removeEventListener('cart-added', listen);
    expect(heard).toEqual([{ sku: 'X' }]);
  });
});
