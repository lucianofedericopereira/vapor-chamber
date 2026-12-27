/**
 * `VcTransition` lets go of the element it took out, while it stays mounted.
 * Why: a transition kept for the life of a page (a modal, a drawer) would hold every element it ever removed, and the block that rendered it, until it showed again: the shape Vue 3.6.0-rc.20 fixed in Suspense (#16710), a one-shot callback left on a long-lived holder.
 * Shows: after an awaited leave, and after an awaited enter cancelled by a leave, the removed element is collected with the component still mounted; a control holding the element itself is not collected, so the probe sees a retained one.
 * See: log 36.F63, src/transitions/vapor.ts
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as vue from 'vue';
import { describe, expect, it } from 'vitest';
import { createAsyncCommandBus } from '../../src/command-bus';
import { VcTransition } from '../../src/transitions/vapor';
import { bindVapor } from '../bind-vapor';
import { compileVaporSource } from '../compile-vapor';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const v = vue as any;
const settle = () => new Promise((r) => setTimeout(r, 0));

async function collected(ref: WeakRef<object>): Promise<boolean> {
  for (let i = 0; i < 10 && ref.deref() !== undefined; i++) {
    await settle();
    gc();
  }
  return ref.deref() === undefined;
}

/** Mounts `VcTransition` around a `<section>` on an async bus; returns a WeakRef to the first section. */
async function mountedThenClosed(keepStrong: boolean) {
  const bus = createAsyncCommandBus({ onMissing: 'ignore' });
  const render = bindVapor(v, await compileVaporSource('<VcTransition :show="s.open" :bus="bus"><section>x</section></VcTransition>'));
  const s = v.reactive({ open: true });
  const host = document.createElement('div');
  const app = v.createVaporApp(v.defineVaporComponent({ setup: () => render({ s, bus }) }));
  app.component('VcTransition', VcTransition);
  app.mount(host);
  await settle();
  let strong: Element | null = host.querySelector('section');
  const ref = new WeakRef(strong as Element);
  const held = keepStrong ? strong : null;
  strong = null;
  s.open = false;
  for (let i = 0; i < 5; i++) await settle();
  expect(host.querySelector('section')).toBeNull();
  return { ref, held, app, s };
}

describe('VcTransition retention', () => {
  it('control: an element the test holds is not collected', async () => {
    const { ref, held, app } = await mountedThenClosed(true);
    expect(await collected(ref)).toBe(false);
    expect(held).not.toBeNull();
    app.unmount();
  });

  it('the element an awaited leave removed is collected while the component stays mounted', async () => {
    const { ref, app } = await mountedThenClosed(false);
    expect(await collected(ref)).toBe(true);
    app.unmount();
  });

  it('the element of an awaited enter cancelled by a leave is collected', async () => {
    let releaseLeave!: () => void;
    const leaveGate = new Promise<void>((resolve) => { releaseLeave = resolve; });
    const bus = createAsyncCommandBus({ onMissing: 'ignore' });
    bus.register('modalEnter', () => new Promise<void>(() => {}));
    bus.register('modalLeave', () => leaveGate);
    const render = bindVapor(v, await compileVaporSource('<VcTransition :show="s.open" namespace="modal" :bus="bus"><section>x</section></VcTransition>'));
    const s = v.reactive({ open: false });
    const host = document.createElement('div');
    const app = v.createVaporApp(v.defineVaporComponent({ setup: () => render({ s, bus }) }));
    app.component('VcTransition', VcTransition);
    app.mount(host);
    await settle();
    let strong: Element | null = null;
    s.open = true;
    await settle();
    strong = host.querySelector('section');
    const ref = new WeakRef(strong as Element);
    strong = null;
    s.open = false;
    await settle();
    releaseLeave();
    for (let i = 0; i < 5; i++) await settle();
    expect(host.querySelector('section')).toBeNull();
    expect(await collected(ref)).toBe(true);
    app.unmount();
  });
});
