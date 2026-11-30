/**
 * The happy-dom environment: a Window, its globals, and their teardown.
 *
 * The environment is vc-test's; the DOM is not. `happy-dom` is the package the
 * suite already uses under Vitest, so loading it here keeps the two runners on
 * the same DOM instead of growing a second, worse one. The method is Vitest's
 * environment-happy-dom, read from `vitest/dist` on 2026-11-30: a `GlobalWindow`
 * (which shares Node's intrinsics), the window's own keys installed as getters
 * over `globalThis`, `window`/`self`/`top`/`parent` pointing at the global
 * itself, and `document.defaultView` rewritten the same way. Teardown aborts the
 * window, then restores every descriptor this module replaced.
 *
 * `jsdom` is not built: its seven files live in the panel, not this suite.
 */
import { GlobalWindow, Window } from 'happy-dom';

const WindowClass = GlobalWindow || Window;

// Node's own globals. A window copy of any of these is either the same object
// (a GlobalWindow shares the intrinsics) or would break the runner: overriding
// Object, Promise, process or the timers is not a DOM.
const KEEP_NODE = new Set([
  'globalThis', 'global', 'process', 'Buffer', 'console', 'module', 'require', 'exports', '__dirname', '__filename',
  'Object', 'Function', 'Array', 'Number', 'String', 'Boolean', 'Symbol', 'BigInt', 'Math', 'JSON', 'Reflect', 'Proxy',
  'Promise', 'Intl', 'Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
  'AggregateError', 'WeakMap', 'WeakSet', 'Map', 'Set', 'WeakRef', 'FinalizationRegistry', 'ArrayBuffer',
  'SharedArrayBuffer', 'DataView', 'Atomics', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array',
  'Int8Array', 'Int16Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'TextEncoder', 'TextDecoder', 'URLSearchParams', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'setImmediate', 'clearImmediate', 'queueMicrotask', 'structuredClone', 'performance', 'crypto',
]);

// Present in Node and in the window, and the window's must win: an `Event`
// from Node cannot be dispatched on a happy-dom node, and `window.addEventListener`
// must reach the window whose document the test uses.
const FORCE = new Set([
  'document', 'navigator', 'location', 'customElements', 'history', 'screen', 'localStorage', 'sessionStorage',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'getComputedStyle', 'matchMedia',
  'requestAnimationFrame', 'cancelAnimationFrame', 'postMessage', 'fetch', 'atob', 'btoa',
]);

// These point at the global object itself, as they do under Vitest's environment.
const SELF = ['window', 'self', 'top', 'parent'];

/**
 * Install a fresh window over `globalThis`.
 *
 * @param {{ url?: string, settings?: Record<string, unknown> }} [options] `environmentOptions.happyDOM`
 * @returns {Promise<{ window: import('happy-dom').Window, close: () => Promise<void> }>}
 */
export async function createDom(options = {}) {
  const win = new WindowClass({
    ...options,
    console: globalThis.console,
    url: options.url || 'http://localhost:3000',
    settings: { ...options.settings, disableErrorCapturing: true },
  });
  /** @type {Map<string, PropertyDescriptor | undefined>} */
  const saved = new Map();
  /** @type {Map<string, unknown>} */
  const overridden = new Map();

  const install = (key, descriptor) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, descriptor);
  };

  for (const key of Object.getOwnPropertyNames(win)) {
    if (SELF.includes(key) || KEEP_NODE.has(key)) continue;
    const value = win[key];
    if (value === undefined) continue;
    const present = key in globalThis;
    // A class the window defines and Node also has (Event, Blob, URL, ...) must
    // be the window's; a plain data key stays Node's unless FORCE asks for it.
    const differs = present && value !== globalThis[key] && /^[A-Z]/.test(key) && typeof value === 'function';
    if (present && !FORCE.has(key) && !differs) continue;
    const bound = typeof value === 'function' && !/^[A-Z]/.test(key) ? value.bind(win) : value;
    install(key, {
      configurable: true,
      enumerable: true,
      get: () => (overridden.has(key) ? overridden.get(key) : bound),
      set: (next) => {
        overridden.set(key, next);
        win[key] = next;
      },
    });
  }
  for (const key of SELF) {
    install(key, { configurable: true, enumerable: true, get: () => globalThis });
  }
  if (globalThis.document?.defaultView) {
    Object.defineProperty(globalThis.document, 'defaultView', { configurable: true, enumerable: true, get: () => globalThis });
  }

  return {
    window: win,
    async close() {
      const happy = win.happyDOM;
      try {
        if (win.close && happy?.abort) {
          await happy.abort();
          win.close();
        } else happy?.cancelAsync?.();
      } catch {
        // A window that already closed is not an error at teardown.
      }
      for (const [key, descriptor] of saved) {
        try {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        } catch {}
      }
      saved.clear();
    },
  };
}
