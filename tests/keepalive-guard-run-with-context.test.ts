// @vitest-environment happy-dom
/**
 * The KeepAlive guard (`tryKeepAliveHooks`) inside `app.runWithContext()`, where an injection context exists and no component does.
 * Why: the guard asks "am I in a setup?" so that `onDeactivated` / `onActivated` are never called where Vue warns. `hasInjectionContext()` is true inside `app.runWithContext()` with no component, so a composable called there (a router guard, a store set up through the app) made Vue warn twice. Vue 3.6.0-rc.17's `useInstanceInfo()` is null there and non-null in a Vapor or vDOM setup (log 36.F60).
 * Shows: with Vue's full namespace wired, `tryKeepAliveHooks` and `useCommandHistory()` inside `app.runWithContext()` make no Vue warning and register no hook; `src/vapor.ts` hands `configureVue()` a `useInstanceInfo` in development and makes no such call in production, where the warning does not exist and a bundler drops the statement and the import; on the `vue35` copy, which has no `useInstanceInfo`, the guard still answers through `hasInjectionContext()` and Vue still warns there, the limitation as it stands on 3.5. That the guard still registers inside a real setup is pinned by tests/keepalive-input-scope-fixture.test.ts (Vapor) and tests/keepalive-pause-fixture.test.ts (vDOM).
 * See: src/chamber.ts (tryKeepAliveHooks), tests/vapor/vapor-subpath-wiring.test.ts, tests/vue-subpath-wiring-fixture.test.ts
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const WITH_VAPOR = 'vue/dist/vue.runtime-with-vapor.esm-browser.js';
const VUE35 = 'vue35/dist/vue.runtime.esm-browser.js';

/** The two warnings Vue gives for a lifecycle hook called with no component. */
const hookWarnings = (warned: string[]) => warned.filter((w) => /on(De)?[Aa]ctivated is called when there is no active component instance/.test(w));

/** What a browser does with `import('vue')` inside a built bundle: only what is wired counts. */
function makeBareSpecifierUnresolvable(): void {
  vi.doMock('vue', () => {
    throw new Error("Failed to resolve module specifier 'vue'.");
  });
}

/** Runs `fn` and returns what Vue warned while it ran. */
function warningsDuring(fn: () => void): string[] {
  const warned: string[] = [];
  const spy = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
    warned.push(String(a[0]));
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return warned;
}

describe('the KeepAlive guard inside app.runWithContext()', () => {
  afterEach(() => {
    vi.doUnmock('vue');
    vi.resetModules();
  });

  it('with the full Vue namespace: no hook registered, no Vue warning', async () => {
    makeBareSpecifierUnresolvable();
    vi.resetModules();
    const v: any = await import(/* @vite-ignore */ WITH_VAPOR);
    const chamber: any = await import('../src/chamber');
    chamber.configureVue(v);

    const app = v.createApp({});
    let paused = 0;
    const warned = warningsDuring(() =>
      app.runWithContext(() =>
        chamber.tryKeepAliveHooks(
          () => paused++,
          () => {},
        ),
      ),
    );
    expect(hookWarnings(warned)).toEqual([]);
    expect(paused).toBe(0);
    // The control: the same context is an injection context, which is why hasInjectionContext() alone let the hooks through.
    expect(app.runWithContext(() => v.hasInjectionContext())).toBe(true);
    expect(app.runWithContext(() => v.useInstanceInfo())).toBeNull();
  });

  it('a composable created there (useCommandHistory) makes no Vue warning', async () => {
    makeBareSpecifierUnresolvable();
    vi.resetModules();
    const v: any = await import(/* @vite-ignore */ WITH_VAPOR);
    const chamber: any = await import('../src/chamber');
    const { createCommandBus } = await import('../src/command-bus');
    chamber.configureVue(v);
    chamber.setCommandBus(createCommandBus());

    const app = v.createApp({});
    let history: { dispose: () => void } | undefined;
    const warned = warningsDuring(() =>
      app.runWithContext(() => {
        history = chamber.useCommandHistory();
      }),
    );
    expect(hookWarnings(warned)).toEqual([]);
    history?.dispose();
  });

  // Every configureVue() call src/vapor.ts makes, read off the calls themselves so the probe cannot stand in for them.
  async function vaporWiring(nodeEnv: string): Promise<Record<string, unknown>[]> {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.resetModules();
    const calls: Record<string, unknown>[] = [];
    vi.doMock('../src/chamber', async (importOriginal) => {
      const real = await importOriginal<typeof import('../src/chamber')>();
      return { ...real, configureVue: (vue: Record<string, unknown>) => { calls.push(vue); return real.configureVue(vue); } };
    });
    try {
      await import('../src/vapor');
    } finally {
      vi.doUnmock('../src/chamber');
      vi.unstubAllEnvs();
    }
    if (!calls.some((c) => 'createVaporApp' in c)) throw new Error('src/vapor.ts made no configureVue() call with its Vapor entries');
    return calls;
  }

  it('/vapor wires useInstanceInfo in development', async () => {
    const calls = await vaporWiring('development');
    expect(calls.filter((c) => typeof c.useInstanceInfo === 'function')).toHaveLength(1);
  });

  // The warning it prevents is development-only, and production gets the same result without it: the statement is folded and the import dropped, so a production /vapor app is the bytes it was (+914 B min / +293 B brotli when wired always, log 36.F60, 36.F60.4).
  it('/vapor passes no useInstanceInfo in production', async () => {
    const calls = await vaporWiring('production');
    expect(calls.some((c) => 'useInstanceInfo' in c)).toBe(false);
  });

  // A production server's probe resolves Vue's full namespace: it must not start paying for useInstanceInfo there.
  // DEV (src/dev.ts) is read when the module loads, so production is set before the modules load, as in a production app.
  it('in production the full namespace wires no useInstanceInfo: the guard is as before', async () => {
    makeBareSpecifierUnresolvable();
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    let v: any;
    let chamber: any;
    try {
      v = await import(/* @vite-ignore */ WITH_VAPOR);
      chamber = await import('../src/chamber');
      chamber.configureVue(v);
    } finally {
      vi.unstubAllEnvs();
    }
    const app = v.createApp({});
    const warned = warningsDuring(() =>
      app.runWithContext(() =>
        chamber.tryKeepAliveHooks(
          () => {},
          () => {},
        ),
      ),
    );
    // This dist is Vue's development build, so it warns: proof the guard let the hooks through, as it did before rc.17.
    expect(hookWarnings(warned)).toHaveLength(2);
  });

  it('on Vue 3.5 (no useInstanceInfo) the guard answers through hasInjectionContext(), as before', async () => {
    makeBareSpecifierUnresolvable();
    vi.resetModules();
    const v: any = await import(/* @vite-ignore */ VUE35);
    expect(v.version).toMatch(/^3\.5\./);
    expect(v.useInstanceInfo).toBeUndefined();
    const chamber: any = await import('../src/chamber');
    chamber.configureVue(v);

    // Inside a setup the guard still registers: Vue raises no warning, and the hooks reach the instance.
    const warnedInSetup = warningsDuring(() => {
      const app = v.createApp({
        setup() {
          chamber.tryKeepAliveHooks(
            () => {},
            () => {},
          );
          return () => null;
        },
      });
      app.mount(document.createElement('div'));
      app.unmount();
    });
    expect(hookWarnings(warnedInSetup)).toEqual([]);

    // Inside runWithContext, 3.5 has nothing to tell it apart from a setup: Vue warns, as it did before rc.17.
    const app = v.createApp({});
    const warned = warningsDuring(() =>
      app.runWithContext(() =>
        chamber.tryKeepAliveHooks(
          () => {},
          () => {},
        ),
      ),
    );
    expect(hookWarnings(warned)).toHaveLength(2);
  });
});
