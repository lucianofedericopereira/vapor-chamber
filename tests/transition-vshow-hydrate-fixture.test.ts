// @vitest-environment happy-dom
/**
 * The transition bridge on an `appear` <Transition v-bind="t"> whose root v-show hides, server-rendered and hydrated by Vapor.
 * Why: on Vue 3.6.0-rc.17 hydration ran the appear enter for the hidden root, so the bridge dispatched `BeforeEnter Enter AfterEnter` for an element the reader cannot see, and again when it was first shown; an app's enter handler (an animation, a focus) ran twice, the first time on nothing visible. And a root authored `style="display: flex"` came back `display: ''` when shown. Vue 3.6.0-rc.18 skips the appear for a root v-show hides (vuejs/core#16564) and keeps the literal display (#16565, #16546).
 * Shows: hidden at hydration, no command; the first show dispatches the enter once and puts back the literal display; a bound style is kept; a root shown at hydration (control) gets its appear enter and leaves on hide.
 * See: log 36.F61. On rc.17 each hidden case dispatched the three enter commands at hydration and the literal case showed `display: ''`.
 */
import { describe, expect, it, vi } from 'vitest';
import { createCommandBus } from '../src/command-bus';
import { createTransitionBridge } from '../src/transitions';
import { type VaporApi, compileVapor } from './compile-vapor';
import { renderOnTheServer } from './render-on-server';

const WITH_VAPOR = 'vue/dist/vue.runtime-with-vapor.esm-browser.js';
const macrotask = () => new Promise((r) => setTimeout(r, 30));
const source = (attrs: string) => `<Transition appear v-bind="t"><div class="p"${attrs} v-show="s.on">X</div></Transition>`;

/** Server-render, hydrate, then toggle once: the bridge's commands and the element's display at each point. */
async function hydrateThenToggle(attrs: string, on: boolean) {
  const serverBridge = createTransitionBridge({ bus: createCommandBus({ onMissing: 'ignore' }), namespace: 'm' });
  const html = await renderOnTheServer(source(attrs), { s: { on }, t: serverBridge }, true);
  const v = (await import(/* @vite-ignore */ WITH_VAPOR)) as unknown as VaporApi;
  const bus = createCommandBus({ onMissing: 'ignore' });
  const t = createTransitionBridge({ bus, namespace: 'm' });
  const got: string[] = [];
  bus.onAfter((cmd: { action: string }) => {
    got.push(cmd.action.slice(1));
  });
  const s = v.reactive({ on });
  const { render } = await compileVapor(v, source(attrs));
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.appendChild(host);
  const said: string[] = [];
  const w = vi.spyOn(console, 'warn').mockImplementation((...a) => { said.push(String(a[0])); });
  const e = vi.spyOn(console, 'error').mockImplementation((...a) => { said.push(String(a[0])); });
  const app = v.createVaporSSRApp(v.defineVaporComponent({ setup: () => render({ s, t }) }));
  try {
    app.mount(host);
    await macrotask();
    const el = host.querySelector('.p') as HTMLElement;
    const hydrated = { commands: got.join(' '), display: el.style.display, color: el.style.color };
    got.length = 0;
    s.on = !on;
    await v.nextTick();
    await macrotask();
    return { hydrated, toggled: { commands: got.join(' '), display: el.style.display, color: el.style.color }, said };
  } finally {
    w.mockRestore();
    e.mockRestore();
    app.unmount();
    host.remove();
  }
}

describe('transition bridge, an appear root v-show hides, hydrated by Vapor', () => {
  it('hidden: no command at hydration, the enter once when first shown', async () => {
    expect(await hydrateThenToggle('', false)).toEqual({
      hydrated: { commands: '', display: 'none', color: '' },
      toggled: { commands: 'BeforeEnter Enter AfterEnter', display: '', color: '' },
      said: [],
    });
  });

  it('hidden with a bound style: the style is kept', async () => {
    expect(await hydrateThenToggle(` :style="{ color: 'red' }"`, false)).toEqual({
      hydrated: { commands: '', display: 'none', color: 'red' },
      toggled: { commands: 'BeforeEnter Enter AfterEnter', display: '', color: 'red' },
      said: [],
    });
  });

  it('hidden with a literal display: shown, the literal display is back', async () => {
    expect(await hydrateThenToggle(' style="display: flex"', false)).toEqual({
      hydrated: { commands: '', display: 'none', color: '' },
      toggled: { commands: 'BeforeEnter Enter AfterEnter', display: 'flex', color: '' },
      said: [],
    });
  });

  it('control: shown at hydration, the appear enter runs, and the leave on hide', async () => {
    expect(await hydrateThenToggle('', true)).toEqual({
      hydrated: { commands: 'BeforeEnter Enter AfterEnter', display: '', color: '' },
      toggled: { commands: 'BeforeLeave Leave AfterLeave', display: 'none', color: '' },
      said: [],
    });
  });
});
