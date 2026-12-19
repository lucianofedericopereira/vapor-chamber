// @vitest-environment happy-dom
/**
 * The Vapor outlet asks whether a slot exists without building Vue's slot wrapper.
 * Why: on Vue 3.6.0-rc.20 reading `slots.view` or `slots.default` through the instance's slots proxy builds a wrapper closure and adds a wrappers WeakMap under a symbol to the parent's raw slots object (a hidden-class transition on an object Vue owns). The outlet only tests existence, and `createSlot` resolves the raw slots itself, so both were never used. The proxy's `has` trap answers the same question with neither.
 * Shows: with a `view` slot, with a default slot, and with both, the outlet leaves no own symbol on its raw slots; the control reads `slots.view` once and finds the symbol, so the check sees the wrapper when it is there.
 * See: src/router/vapor.ts, log 36.F63 (router reading F2, lead L2), vuejs/core#16697
 */
import * as Vue from 'vue';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { configureVue, resetCommandBus } from '../../src/chamber';
import { createMemoryHistory } from '../../src/router/history';
import { createRouter } from '../../src/router/index';
import type { RouteRecord } from '../../src/router/types';
import { RouterOutlet } from '../../src/router/vapor';
import { type VaporApi, compileVapor } from '../compile-vapor';

const v = Vue as unknown as VaporApi;
const ROWS: RouteRecord[] = [
  { name: 'layout', path: '/app', component: 'Layout' },
  { name: 'a', path: '/app/a', parent: 'layout', component: 'A' },
];

let done: () => void = () => {};
beforeAll(() => { configureVue(v); });
afterEach(() => { done(); resetCommandBus(); });

/** Mounts `source` as the layout at /app/a; returns the raw slots of the layout's RouterOutlet. */
async function outletRawSlots(source: string): Promise<{ raw: object; slots: Record<string, unknown> }> {
  // RouterOutlet's own options and setup; only the instance Vapor hands setup
  // (the outlet's `ctx`) is kept. The top outlet mounts first, the layout's second.
  const seen: Array<{ rawSlots: object; slots: Record<string, unknown> }> = [];
  const outlet = RouterOutlet as unknown as { setup: (props: unknown, ctx: any) => unknown };
  const Spy = { ...outlet, setup: (props: unknown, ctx: any) => { seen.push(ctx); return outlet.setup(props, ctx); } };
  const A = v.defineVaporComponent({ setup: () => v.template('<p>A</p>', 1)() });
  const layout = await compileVapor(v, source);
  const Layout = v.defineVaporComponent({ setup: () => layout.render({}) });
  const router = createRouter({ base: '', history: createMemoryHistory(''), routes: ROWS, components: { Layout, A } });
  await router.push('/app/a');
  const top = await compileVapor(v, '<RouterOutlet />');
  const host = document.createElement('div');
  const app = v.createVaporApp(v.defineVaporComponent({ setup: () => top.render({}) }));
  app.component('RouterOutlet', Spy);
  app.use(router);
  app.mount(host);
  done = () => { app.unmount(); router.dispose(); done = () => {}; };
  expect([host.textContent, seen.length]).toEqual(['A', 2]);
  return { raw: seen[1].rawSlots, slots: seen[1].slots };
}

describe('the Vapor outlet: slot existence reads', () => {
  it.each([
    ['a view slot', '<RouterOutlet v-slot:view="{ Component }"><main><Component /></main></RouterOutlet>'],
    ['a default slot', '<RouterOutlet><p>none</p></RouterOutlet>'],
    ['both', '<RouterOutlet><template #view="{ Component }"><Component /></template><template #default><p>none</p></template></RouterOutlet>'],
  ])('with %s, no slot wrapper is built on the raw slots', async (_label, source) => {
    const { raw } = await outletRawSlots(source);
    expect(wrappers(raw)).toEqual([]);
  });

  it('control: a read of slots.default builds the wrapper, and the check sees its symbol', async () => {
    const { raw, slots } = await outletRawSlots('<RouterOutlet><p>none</p></RouterOutlet>');
    void slots.default;
    expect(wrappers(raw)).toEqual(['Symbol(Slot wrappers)']);
  });
});

/** The wrappers symbol Vue's getSlot adds (named in its dev build); Vue's own `Slot owner` mark is not ours. */
function wrappers(raw: object): string[] {
  return Object.getOwnPropertySymbols(raw).map(String).filter((s) => s === 'Symbol(Slot wrappers)');
}
