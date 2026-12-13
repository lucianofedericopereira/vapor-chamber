// @vitest-environment happy-dom
/**
 * Stubbing a child of a Vapor page in a test with Vue's own `installVaporComponentTransform`, beside vapor-chamber's bus and directives.
 * Why: Vue Test Utils' stubs do not reach Vapor, and docs/router.md points Vapor tests at this hook instead of a helper of ours. If it stopped seeing a child, stopped passing the template that wrote it, leaked into another app, or broke a page's command binding, that advice would be wrong with nothing failing.
 * Shows: a child stubbed by type never runs its setup while the page's `v-vc-command` still dispatches on the real bus; a child written in a page's template and rendered through a layout's slot reports the page as its owner; stubbing by owner replaces only that child; a transform on one app leaves a second app on the same page real.
 * See: vuejs/core#16572, vuejs/core#16611
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configureVue, getCommandBus, resetCommandBus, setCommandBus, waitForVueDetection } from '../src/chamber';
import { createCommandBus } from '../src/command-bus';
import { vcCommandVapor } from '../src/directives';
import type { VaporApi } from './compile-vapor';

const WITH_VAPOR = 'vue/dist/vue.runtime-with-vapor.esm-browser.js';
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('installVaporComponentTransform with vapor-chamber', () => {
  let v: VaporApi & Record<string, any>;
  const seen: string[] = [];
  beforeAll(async () => {
    await waitForVueDetection();
    v = await import(/* @vite-ignore */ WITH_VAPOR);
    configureVue(v);
  });
  beforeEach(() => {
    resetCommandBus();
    setCommandBus(createCommandBus({ onMissing: 'ignore' }));
    seen.length = 0;
    getCommandBus().onAfter((cmd: { action: string }) => { seen.push(cmd.action); });
  });

  function shapes() {
    let chartSetups = 0;
    // A child a page test does not want: it would fetch, draw, need a canvas.
    const Chart = v.defineVaporComponent({ name: 'Chart', setup() { chartSetups++; return v.template('<canvas class="real"></canvas>', true)(); } });
    // A layout that renders what it is given through its default slot.
    const Layout = v.defineVaporComponent({ name: 'Layout', setup: () => v.createSlot('default') });
    // The page: one Chart written directly, one Chart written inside <Layout>'s slot, and a command button.
    const Page = v.defineVaporComponent({
      name: 'Page',
      setup() {
        const btn = v.template('<button id="add">add</button>', true)();
        v.withVaporDirectives(btn, [[vcCommandVapor, () => 'cartAdd']]);
        const direct = v.createComponent(Chart);
        const slotted = v.createComponent(Layout, null, { default: () => v.createComponent(Chart) });
        return [btn, direct, slotted];
      },
    });
    // Layout's own Chart: written in Layout's template, not the page's.
    const Dashboard = v.defineVaporComponent({
      name: 'Dashboard',
      setup() { return v.createComponent(Layout, null, { default: () => v.createComponent(Chart) }); },
    });
    return { Chart, Layout, Page, Dashboard, setups: () => chartSetups };
  }
  const Stub = () => v.defineVaporComponent({ name: 'ChartStub', setup: () => v.template('<i class="stub"></i>', true)() });

  it('stubs a child by type; the page command still dispatches on the real bus', async () => {
    const { Chart, Page, setups } = shapes();
    const stub = Stub();
    const owners: string[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const app = v.createVaporApp(Page);
    v.installVaporComponentTransform(app, (type: any, owner: any) => {
      if (type === Chart) { owners.push(owner?.type?.name ?? String(owner)); return stub; }
      return type;
    });
    app.mount(host);
    try {
      expect(setups()).toBe(0);
      expect(host.querySelectorAll('i.stub').length).toBe(2);
      // #16611: the slotted Chart's owner is the PAGE that wrote it, not Layout's outlet.
      expect(owners).toEqual(['Page', 'Page']);
      (host.querySelector('#add') as HTMLElement).click();
      await settle();
      expect(seen).toEqual(['cartAdd']);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it('stubs by owner: only the Chart a given template wrote', async () => {
    const { Chart, Layout, Dashboard, setups } = shapes();
    const stub = Stub();
    // Dashboard writes <Layout><Chart/></Layout>; stub Charts written by Dashboard only.
    const Root = v.defineVaporComponent({ name: 'Root', setup: () => [v.createComponent(Dashboard), v.createComponent(Layout, null, { default: () => v.createComponent(Chart) })] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const app = v.createVaporApp(Root);
    v.installVaporComponentTransform(app, (type: any, owner: any) => (type === Chart && owner?.type === Dashboard ? stub : type));
    app.mount(host);
    try {
      expect(host.querySelectorAll('i.stub').length).toBe(1);
      expect(host.querySelectorAll('canvas.real').length).toBe(1);
      expect(setups()).toBe(1);
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it('is per app: a second app on the page (the widget shape) renders the real child', async () => {
    const { Chart, Page, setups } = shapes();
    const stub = Stub();
    const a = document.createElement('div');
    const b = document.createElement('div');
    document.body.append(a, b);
    const appA = v.createVaporApp(Page);
    v.installVaporComponentTransform(appA, (type: any) => (type === Chart ? stub : type));
    const appB = v.createVaporApp(Page);
    appA.mount(a);
    appB.mount(b);
    try {
      expect(a.querySelectorAll('i.stub').length).toBe(2);
      expect(a.querySelectorAll('canvas.real').length).toBe(0);
      expect(b.querySelectorAll('canvas.real').length).toBe(2);
      expect(setups()).toBe(2);
    } finally {
      appA.unmount();
      appB.unmount();
      a.remove();
      b.remove();
    }
  });
});
