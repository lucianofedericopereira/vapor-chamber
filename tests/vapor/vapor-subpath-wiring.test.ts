/**
 * `vapor-chamber/vapor` (src/vapor.ts) wires a real Vapor registry by static import, under the with-vapor `vue` alias.
 * Why: the runtime probe is a bare dynamic `import()` that cannot resolve in a production bundle, so without the static wiring `createVaporChamberApp()` would throw "No Vue detected" in a built Vapor app.
 * Shows: the registry is seeded during module evaluation, `useInstanceInfo` arrives with it (the KeepAlive guard makes no Vue warning inside `app.runWithContext()`), a Vapor app mounts with no `configureVue()` call, root props follow Vue's createApp() plain-values contract, and the KeepAlive guard keeps a dispatch into a deactivated view out of command history.
 * See: tests/vapor-sfc-prod-detection.test.ts, tests/vapor/vapor-subpath-at-module-scope.ts, tests/vue-subpath-wiring-fixture.test.ts
 */

import { describe, expect, it } from 'vitest';
import { compileVapor } from '../compile-vapor';

describe('vapor-chamber/vapor under a real with-vapor Vue', () => {
  it('seeds the registry during module evaluation, before any probe could settle', async () => {
    const { vaporReadyAtModuleScope } = await import('./vapor-subpath-at-module-scope');
    expect(vaporReadyAtModuleScope).toBe(true);
  });

  // Vue 3.6.0-rc.17's useInstanceInfo() tells a setup from app.runWithContext(); the guard reads it only if /vapor wires it (log 36.F60).
  it('wires useInstanceInfo statically: the guard makes no Vue warning inside runWithContext', async () => {
    const { hookWarningsAtModuleScope } = await import('./keepalive-guard-at-module-scope');
    expect(hookWarningsAtModuleScope).toEqual([]);
  });

  it('mounts a real Vapor app with no configureVue() call in user code', async () => {
    const { createVaporChamberApp, defineVaporComponent } = await import('../../src/vapor');
    const v = (await import('vue')) as any;

    const App = defineVaporComponent({
      setup: () => v.template('<div id="mounted">vapor</div>', true)(),
    });
    // The wrappers' null path (no registry) must be unreachable here.
    expect(App).not.toBeNull();

    const host = document.createElement('div');
    document.body.appendChild(host);

    const app = createVaporChamberApp(App as object);
    expect(app).not.toBeNull();
    (app as { mount: (el: Element) => void }).mount(host);

    expect(host.textContent).toContain('vapor');

    (app as { unmount: () => void }).unmount();
    host.remove();
  });

  // Vue's createApp() convention, passed through unchanged since Vue 3.6.0-rc.21 (vuejs/core#16797): a root prop is a plain value, never called as a getter, with no special case for `on*` keys (a widget property also arrives as itself, tests/vapor/widget-shape.test.ts).
  it('root props: plain values, functions are never invoked as getters', async () => {
    const { createVaporChamberApp, defineVaporComponent } = await import('../../src/vapor');
    const v = (await import('vue')) as any;

    let calls = 0;
    const onSave = () => {
      calls++;
    };
    const format = (value: unknown) => String(value);
    const seen: Record<string, unknown> = {};
    const App = defineVaporComponent({
      props: { count: Number, plain: String, onSave: Function, format: Function },
      setup(props: Record<string, unknown>) {
        seen.count = props.count;
        seen.plain = props.plain;
        seen.onSave = props.onSave;
        seen.format = props.format;
        return v.template('<i>root</i>', true)();
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const app = createVaporChamberApp(App as object, {
      count: 1,
      plain: 'as given',
      onSave,
      format,
    });
    (app as { mount: (el: Element) => void }).mount(host);

    expect(seen.count).toBe(1);
    expect(seen.plain).toBe('as given');
    expect(seen.onSave).toBe(onSave);
    expect(seen.format).toBe(format);
    expect(calls).toBe(0);

    (app as { unmount: () => void }).unmount();
    host.remove();
  });

  it('the KeepAlive guard works through this entry, with nothing hand-wired', async () => {
    // /vapor evaluates /vue, so `hasInjectionContext` (which the guard needs in production bundles) must arrive through this entry too.
    const { useCommandHistory } = await import('../../src/vapor');
    // Bus accessors come from the root: /vapor re-exports only the Vue-dependent surface.
    const { setCommandBus, getCommandBus } = await import('../../src/chamber');
    const { createCommandBus } = await import('../../src/command-bus');
    const v = (await import('vue')) as any;

    setCommandBus(createCommandBus());
    const bus = getCommandBus();
    bus.register('cartAdd', () => 'done');

    let history!: { past: { value: Array<{ target: unknown }> } };
    const Cached = v.defineVaporComponent({
      setup() {
        history = useCommandHistory() as never;
        return v.template('<div>cached</div>', true)();
      },
    });
    const Other = v.defineVaporComponent({
      setup: () => v.template('<div>other</div>', true)(),
    });

    const show = v.shallowRef(true);
    // Compiled on the installed Vue: a hand-written `createIf` records one compiler release (rc.20 #16718 changed its signature).
    const shell = await compileVapor(v, '<KeepAlive><Cached v-if="show" /><Other v-else /></KeepAlive>');
    const Root = v.defineVaporComponent({ setup: () => shell.render({ get show() { return show.value; } }) });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const app = v.createVaporApp(Root);
    app.component('Cached', Cached);
    app.component('Other', Other);
    app.mount(host);

    expect(host.textContent).toBe('cached');
    bus.dispatch('cartAdd', 'a');
    show.value = false;
    await v.nextTick();
    expect(host.textContent).toBe('other');
    bus.dispatch('cartAdd', 'b');

    // 'b' was dispatched into a deactivated view; the guard must keep it out.
    expect(history.past.value.map((c) => c.target)).toEqual(['a']);

    app.unmount();
    host.remove();
  });
});
