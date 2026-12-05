// @vitest-environment happy-dom
/**
 * A form's DOM ids (`errorId()`, `aria()`'s `aria-describedby`) on a server that renders many requests, and on the client that hydrates one of them.
 * Why: the ids came from a module counter, so the second request's page said `vc-signup-2-...` and the client's first render `vc-signup-1-...`. Vue warns of the mismatch in development and keeps the server's attribute in production, so an error the client renders later is linked to an id the page does not have, and a screen reader no longer reads it. Created in a component's setup, a form now takes Vue's `useId()`, the same on both sides; Vue 3.6.0-rc.18 makes it count the component that calls it in Vapor too (vuejs/core#16506, #16541).
 * Shows: two requests render the same ids, vDOM and Vapor; the third request's page hydrates with no warning and keeps its ids, vDOM and Vapor; two forms in one component differ; a form made outside a component, or in `app.runWithContext()`, keeps the counter and Vue warns nothing.
 * See: log 36.F61, docs/accessibility.md.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as nodeVue from 'vue';
import { configureVue } from '../src/chamber';
import { createFormBus } from '../src/form';
import { type VaporApi, compileVapor } from './compile-vapor';
import { renderOnTheServer } from './render-on-server';

const WITH_VAPOR = 'vue/dist/vue.runtime-with-vapor.esm-browser.js';
const SOURCE = '<input :aria-describedby="form.errorId(\'email\')"><p :id="form.errorId(\'email\')">e</p>';
const setup = () => ({ form: createFormBus({ id: 'signup', fields: { email: '' } }) });
const ids = (html: string) => [...html.matchAll(/(?:aria-describedby|id)="([^"]+)"/g)].map((m) => m[1]);

/** Console warnings and errors, Vue's hydration mismatch among them. */
function watchConsole() {
  const said: string[] = [];
  const w = vi.spyOn(console, 'warn').mockImplementation((...a) => { said.push(String(a[0])); });
  const e = vi.spyOn(console, 'error').mockImplementation((...a) => { said.push(String(a[0])); });
  return { said, restore: () => { w.mockRestore(); e.mockRestore(); } };
}

afterEach(() => { vi.restoreAllMocks(); });

describe.each([['vDOM', false], ['Vapor', true]] as const)('form ids rendered on the server (%s server build)', (_name, vapor) => {
  it('are the same for every request of the same page', async () => {
    configureVue(nodeVue);
    const first = await renderOnTheServer(SOURCE, {}, vapor, setup);
    const second = await renderOnTheServer(SOURCE, {}, vapor, setup);
    expect(ids(first)).toHaveLength(2);
    expect(ids(first)[0]).toBe(ids(first)[1]);
    expect(second).toBe(first);
  });
});

describe('a page from a later request, hydrated', () => {
  it('vDOM: hydrates with no warning and keeps its ids', async () => {
    configureVue(nodeVue);
    for (let i = 0; i < 2; i++) await renderOnTheServer(SOURCE, {}, false, setup);
    const html = await renderOnTheServer(SOURCE, {}, false, setup);
    const host = document.createElement('div');
    host.innerHTML = html;
    const c = watchConsole();
    const app = nodeVue.createSSRApp({
      setup,
      render(this: { form: ReturnType<typeof setup>['form'] }) {
        const id = this.form.errorId('email');
        return [nodeVue.h('input', { 'aria-describedby': id }), nodeVue.h('p', { id }, 'e')];
      },
    });
    app.mount(host);
    c.restore();
    expect(c.said.filter((s) => /mismatch/i.test(s))).toEqual([]);
    expect(ids(host.innerHTML)).toEqual(ids(html));
    app.unmount();
  });

  it('Vapor: hydrates with no warning and keeps its ids', async () => {
    configureVue(nodeVue);
    for (let i = 0; i < 2; i++) await renderOnTheServer(SOURCE, {}, true, setup);
    const html = await renderOnTheServer(SOURCE, {}, true, setup);
    const v = (await import(/* @vite-ignore */ WITH_VAPOR)) as unknown as VaporApi;
    configureVue(v);
    const { render } = await compileVapor(v, SOURCE);
    const host = document.createElement('div');
    host.innerHTML = html;
    const c = watchConsole();
    const app = v.createVaporSSRApp(v.defineVaporComponent({ setup: () => render(setup()) }));
    app.mount(host);
    c.restore();
    expect(c.said.filter((s) => /mismatch|hydrat/i.test(s))).toEqual([]);
    expect(ids(host.innerHTML)).toEqual(ids(html));
    app.unmount();
    configureVue(nodeVue);
  });
});

describe('form ids outside a component', () => {
  it('two forms in one component get different ids', async () => {
    configureVue(nodeVue);
    const html = await renderOnTheServer('<p :id="a.errorId(\'x\')"></p><p :id="b.errorId(\'x\')"></p>', {}, false, () => ({
      a: createFormBus({ id: 'f', fields: { x: '' } }),
      b: createFormBus({ id: 'f', fields: { x: '' } }),
    }));
    const [a, b] = ids(html);
    expect(a).not.toBe(b);
  });

  it('a form made outside a component keeps the counter, unique on the page', () => {
    configureVue(nodeVue);
    const a = createFormBus({ id: 'loose', fields: { x: '' } }).errorId('x');
    const b = createFormBus({ id: 'loose2', fields: { x: '' } }).errorId('x');
    expect(a).toMatch(/^vc-loose-\d+-x-error$/);
    expect(b).toMatch(/^vc-loose2-\d+-x-error$/);
  });

  it('a form made in app.runWithContext() keeps the counter, and Vue warns nothing', () => {
    configureVue(nodeVue);
    const app = nodeVue.createApp({});
    const c = watchConsole();
    const id = app.runWithContext(() => createFormBus({ id: 'ctx', fields: { x: '' } }).errorId('x'));
    c.restore();
    expect(id).toMatch(/^vc-ctx-\d+-x-error$/);
    expect(c.said).toEqual([]);
  });
});
