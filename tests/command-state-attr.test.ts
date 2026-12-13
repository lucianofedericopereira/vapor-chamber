// @vitest-environment happy-dom
/**
 * `data-vc-state` carries what `v-vc-command` writes as `vc-loading` / `vc-error`, and survives a bound `:class`.
 * Why: Vue writes the class of an element with a bound `:class` whole, at that binding's next update: an element's own `:class` and a component root's fallthrough `:class` alike, on vDOM and on Vapor. The two classes are then gone while the command is still in flight or failed, with nothing reported. Vue writes only the attributes it binds.
 * Shows: under a `:class` that moves mid-flight and after a failure, on both renderers, the classes are lost and `data-vc-state` reads `loading`, then `error`; a success removes it; the next press replaces `error` with `loading`; an older send that fails while a newer one is in flight leaves `loading`.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { configureVue, resetCommandBus, setCommandBus, waitForVueDetection } from '../src/chamber';
import { createAsyncCommandBus } from '../src/command-bus';
import { createDirectivePlugin, vcCommandVapor } from '../src/directives';
import { compileVapor, type VaporApi } from './compile-vapor';

const WITH_VAPOR = 'vue/dist/vue.runtime-with-vapor.esm-browser.js';
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

type V = VaporApi & Record<string, any>;
let v: V;
beforeAll(async () => {
  await waitForVueDetection();
  v = (await import(/* @vite-ignore */ WITH_VAPOR)) as V;
  configureVue(v);
});

/** An async bus whose `cartAdd` answers when the test says. */
function controlledBus() {
  resetCommandBus();
  const bus = createAsyncCommandBus();
  const pending: Array<{ resolve: (x: unknown) => void; reject: (e: Error) => void }> = [];
  bus.register('cartAdd', () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  setCommandBus(bus as never);
  return Object.assign(pending, { bus });
}

const unmounts: Array<() => void> = [];
afterEach(() => {
  for (const u of unmounts.splice(0)) u();
  // The suite's runner shares module state across files: leave the default shared bus behind.
  resetCommandBus();
});

/** Mounts one shape; `move(n)` changes the bound class. */
async function mount(renderer: 'vapor' | 'vdom', shape: 'own' | 'root') {
  const s = v.reactive({ c: 'c1' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  let app: any;
  if (renderer === 'vapor') {
    const child = await compileVapor(v, shape === 'own' ? `<button :class="s.c" v-vc-command="'cartAdd'">go</button>` : '<button>go</button>');
    const parent = await compileVapor(v, shape === 'own' ? '<Child />' : `<Child :class="s.c" v-vc-command="'cartAdd'" />`);
    app = v.createVaporApp(v.defineVaporComponent({ setup: () => parent.render({ s }) }));
    app.directive('vc-command', vcCommandVapor);
    app.component('Child', v.defineVaporComponent({ setup: () => child.render({ s }) }));
  } else {
    const dir = () => v.resolveDirective('vc-command');
    const Child = { render: () => (shape === 'own' ? v.withDirectives(v.h('button', { class: s.c }, 'go'), [[dir(), 'cartAdd']]) : v.h('button', null, 'go')) };
    app = v.createApp({ render: () => (shape === 'own' ? v.h(Child) : v.withDirectives(v.h(Child, { class: s.c }), [[dir(), 'cartAdd']])) });
    app.use(createDirectivePlugin());
  }
  app.mount(host);
  unmounts.push(() => {
    app.unmount();
    host.remove();
  });
  const btn = host.querySelector('button') as HTMLButtonElement;
  let n = 1;
  const move = async () => {
    s.c = `c${++n}`;
    await v.nextTick();
  };
  return { btn, move };
}

describe('data-vc-state under a moving :class', () => {
  for (const renderer of ['vapor', 'vdom'] as const) {
    for (const shape of ['own', 'root'] as const) {
      const label = shape === 'own' ? "the element's own :class" : "a component root's fallthrough :class";
      it(`${renderer}, ${label}: loading, then error, survive; the classes do not`, async () => {
        const pending = controlledBus();
        const { btn, move } = await mount(renderer, shape);

        btn.click();
        await settle();
        expect(btn.getAttribute('data-vc-state')).toBe('loading');
        expect(btn.classList.contains('vc-loading')).toBe(true);
        await move();
        expect(btn.getAttribute('data-vc-state')).toBe('loading');
        // What the attribute is for: the bound class took the class away.
        expect(btn.classList.contains('vc-loading')).toBe(false);

        pending[0]!.reject(new Error('down'));
        await settle();
        expect(btn.getAttribute('data-vc-state')).toBe('error');
        await move();
        expect(btn.getAttribute('data-vc-state')).toBe('error');
        expect(btn.classList.contains('vc-error')).toBe(false);

        // The next press replaces the error; its success removes the attribute.
        btn.click();
        await settle();
        expect(btn.getAttribute('data-vc-state')).toBe('loading');
        pending[1]!.resolve('ok');
        await settle();
        expect(btn.hasAttribute('data-vc-state')).toBe(false);
      });
    }
  }
});

describe('data-vc-state with more than one send in flight', () => {
  it('an older send that fails while a newer one is in flight leaves loading', async () => {
    const pending = controlledBus();
    const host = document.createElement('div');
    host.innerHTML = '<input data-vc-command="cartAdd">';
    document.body.appendChild(host);
    const { bindCommands } = await import('../src/command-binding');
    const unbind = bindCommands(host, { bus: pending.bus as never });
    unmounts.push(() => {
      unbind();
      host.remove();
    });
    const input = host.querySelector('input') as HTMLInputElement;
    input.value = 'a';
    input.dispatchEvent(new Event('input'));
    input.value = 'ab';
    input.dispatchEvent(new Event('input'));
    await settle();
    expect(pending).toHaveLength(2);
    pending[0]!.reject(new Error('old'));
    await settle();
    expect(input.getAttribute('data-vc-state')).toBe('loading');
    pending[1]!.resolve('ok');
    await settle();
    expect(input.hasAttribute('data-vc-state')).toBe(false);
  });
});
