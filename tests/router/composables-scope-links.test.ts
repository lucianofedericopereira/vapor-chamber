/**
 * The router composables' computeds read from inside their component's scope, as a lifecycle hook reads them, across navigations.
 * Why: on Vue 3.6.0-rc.17 a computed read with an effect scope active and no effect running was linked to that scope again on each read after a change. Reading two of them by turns, as a hook reading `useRoute()` and `useMenu()` does, grew the component's scope by a link per computed per navigation until it unmounted. Vue 3.6.0-rc.18 links each once (vuejs/core#16507).
 * Shows: after 30 navigations each read inside the scope, the scope holds one link per computed it reads, and stopping it releases them.
 * See: log 36.F61. On rc.17's reactivity the scope went from 3 links to 93 over the 30 navigations.
 */
import { describe, expect, it } from 'vitest';
import { createApp, effectScope } from 'vue';
import { useBreadcrumbs, useMenu, useRoute } from '@router/composables';
import { ROUTER_KEY } from '@router/keys';
import { makeRouter } from './fixture';

/** Vue 3.6's EffectScope is a reactive node with a `deps` list; Vue 3.5's is not. */
const links = (scope: object): number | undefined => {
  if (!('deps' in scope)) return undefined;
  let n = 0;
  for (let d = (scope as { deps?: { nextDep?: unknown } }).deps; d; d = d.nextDep as typeof d) n++;
  return n;
};

describe('router composables read inside their scope', () => {
  it('link to the scope once each, however many navigations they are read after', async () => {
    const router = makeRouter();
    await router.push('/');
    const app = createApp({});
    app.provide(ROUTER_KEY, router);
    const scope = effectScope();
    const reads = app.runWithContext(() => scope.run(() => [useRoute(), useMenu(), useBreadcrumbs()])!);
    // Three: useMenu's inner path computed is read by its outer one, not by the scope.
    const read = () => scope.run(() => { for (const r of reads) void r.value; });
    read();
    const settled = links(scope);
    if (settled === undefined) return; // Vue 3.5: no scope links to count
    for (let i = 0; i < 30; i++) {
      await router.push(i % 2 === 0 ? '/list' : '/');
      read();
    }
    expect(links(scope)).toBe(settled);
    expect(settled).toBe(3);
    scope.stop();
    expect(links(scope)).toBe(0);
  });
});
