/**
 * The DOM environments, happy-dom and jsdom: a Window, its globals, and their teardown.
 *
 * The environment is vc-test's; the DOM is not. `happy-dom` and `jsdom` are the
 * packages a suite already uses under Vitest, so loading them here keeps the two
 * runners on the same DOM instead of growing a second, worse one. The method is
 * Vitest's environments, read from `vitest/dist` on 2026-11-30: the window's own
 * keys installed as getters over `globalThis`, `window`/`self`/`top`/`parent`
 * pointing at the global itself, and `document.defaultView` rewritten the same
 * way. Teardown closes the window, then restores every descriptor this module
 * replaced.
 *
 * happy-dom's `GlobalWindow` shares Node's intrinsics. jsdom's window has its
 * own, so the same key rules keep Node's (KEEP_NODE) and take the DOM's classes.
 * jsdom is imported only when a file declares it: a project with no jsdom file
 * needs no jsdom installed.
 */
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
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

// The language's own globals, as a fresh realm has them: RegExp, Date, Iterator and the rest.
// jsdom's window is another realm with its own; installed over Node's, a regex Node made was no
// longer `instanceof RegExp`, and Vite's alias matcher failed on every import a jsdom file made.
// happy-dom's GlobalWindow shares Node's, so for it this changes nothing.
const INTRINSICS = new Set(runInNewContext('Object.getOwnPropertyNames(globalThis)'));

// Present in Node and in the window, and the window's must win: an `Event`
// from Node cannot be dispatched on a happy-dom node, and `window.addEventListener`
// must reach the window whose document the test uses.
const FORCE = new Set([
  'document', 'navigator', 'location', 'customElements', 'history', 'screen', 'localStorage', 'sessionStorage',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'getComputedStyle', 'matchMedia',
  'requestAnimationFrame', 'cancelAnimationFrame', 'postMessage', 'fetch', 'atob', 'btoa',
]);

// The window's members that live on its prototype, not on the window: jsdom's
// window has `addEventListener` and the rest only through `Window.prototype`,
// so its own names alone leave them out. Vitest's list (OTHER_KEYS), installed
// beside the own names, by the same rules.
const WINDOW_KEYS = [
  'addEventListener', 'alert', 'blur', 'cancelAnimationFrame', 'close', 'confirm', 'createPopup', 'dispatchEvent',
  'document', 'focus', 'frames', 'getComputedStyle', 'history', 'innerHeight', 'innerWidth', 'length', 'localStorage',
  'location', 'matchMedia', 'moveBy', 'moveTo', 'name', 'navigator', 'open', 'outerHeight', 'outerWidth', 'pageXOffset',
  'pageYOffset', 'postMessage', 'print', 'prompt', 'removeEventListener', 'requestAnimationFrame', 'resizeBy', 'resizeTo',
  'screen', 'screenLeft', 'screenTop', 'screenX', 'screenY', 'scroll', 'scrollBy', 'scrollLeft', 'scrollTo', 'scrollTop',
  'scrollX', 'scrollY', 'sessionStorage', 'stop', 'Window',
];

// These point at the global object itself, as they do under Vitest's environment.
const SELF = ['window', 'self', 'top', 'parent'];

/**
 * Install a fresh happy-dom window over `globalThis`.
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

  return installWindow(win, async () => {
    const happy = win.happyDOM;
    try {
      if (win.close && happy?.abort) {
        await happy.abort();
        win.close();
      } else happy?.cancelAsync?.();
    } catch {
      // A window that already closed is not an error at teardown.
    }
  });
}

/**
 * Install a fresh jsdom window over `globalThis`, as Vitest's jsdom environment
 * makes it: an empty HTML document at `http://localhost:3000`, visual (so
 * `requestAnimationFrame` exists), its scripts run.
 *
 * @param {Record<string, unknown> & { html?: string }} [options] `environmentOptions.jsdom`
 */
export async function createJsdom(options = {}) {
  // jsdom is CommonJS: required, from beside this file, so a project's own jsdom answers and nothing
  // loads it until a file asks for it.
  const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom');
  const { html = '<!DOCTYPE html>', ...rest } = options;
  const dom = new JSDOM(html, {
    pretendToBeVisual: true,
    runScripts: 'dangerously',
    url: 'http://localhost:3000',
    virtualConsole: new VirtualConsole().forwardTo(globalThis.console),
    ...rest,
  });

  return installWindow(dom.window, async () => {
    dom.window.close();
  });
}

/**
 * The window's own keys over `globalThis`, and a close that runs `closeWindow`
 * and then restores every descriptor it replaced.
 *
 * @template W
 * @param {W} win
 * @param {() => Promise<void>} closeWindow
 * @returns {{ window: W, close: () => Promise<void> }}
 */
function installWindow(win, closeWindow) {
  /** @type {Map<string, PropertyDescriptor | undefined>} */
  const saved = new Map();
  /** @type {Map<string, unknown>} */
  const overridden = new Map();

  const install = (key, descriptor) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, descriptor);
  };

  for (const key of new Set([...Object.getOwnPropertyNames(win), ...WINDOW_KEYS])) {
    if (SELF.includes(key) || KEEP_NODE.has(key) || INTRINSICS.has(key)) continue;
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
      await closeWindow();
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
