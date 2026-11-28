// @vitest-environment happy-dom
/**
 * A background refresh that settles before its navigation commits lands with that commit.
 * Why: router.md promises the fresh value patches into the snapshot when it lands; one settling while the page still loaded was dropped (the location was not yet the committed one), and the page kept the stale value for good.
 * Shows: a refresh settling before the commit is in the committed data, and isRevalidating ends; a superseded navigation's early refresh lands nowhere; a refresh after the commit still patches.
 * See: src/router/engine.ts trackRevalidation, log 36.F60.17
 */
import { describe, expect, it } from 'vitest';
import type { RouteRecord } from '@router/types';
import { makeRouter as fixtureRouter } from './fixture';

const ROWS: RouteRecord[] = [
  { name: 'shell', path: '/', parent: null },
  { name: 'home', path: '/', parent: 'shell', component: 'Home' },
  { name: 'list', path: '/list', parent: 'shell', component: 'List', load: 'rows:list' },
  { name: 'other', path: '/other', parent: 'shell', component: 'Home' },
];

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
type Ctx = { revalidate: (fresh: Promise<unknown>) => void };

function makeRouter(handler: (ref: string, loc: unknown, rec: unknown, signal: AbortSignal, ctx: Ctx) => unknown) {
  return fixtureRouter({ routes: ROWS, loaders: { prefixes: { 'rows:': handler as never } } });
}

describe('a refresh that settles before the commit', () => {
  it('lands with the commit', async () => {
    let finish!: () => void;
    const router = makeRouter((_r, _l, _x, _s, ctx) => {
      ctx.revalidate(Promise.resolve('fresh'));
      return new Promise((resolve) => { finish = () => resolve('stale'); });
    });
    await router.isReady();
    const going = router.push('/list');
    await flush(); // the refresh has settled; the page still loads
    finish();
    expect(await going).toBeNull();
    expect(router.currentRoute.value.data.get('list')).toBe('fresh');
    await flush();
    expect(router.currentRoute.value.data.get('list')).toBe('fresh');
    expect(router.isRevalidating.value).toBe(false);
    router.dispose();
  });

  it("a superseded navigation's early refresh lands nowhere", async () => {
    const finish: Array<() => void> = [];
    const router = makeRouter((_r, _l, _x, _s, ctx) => {
      ctx.revalidate(Promise.resolve('fresh'));
      return new Promise((resolve) => finish.push(() => resolve('stale')));
    });
    await router.isReady();
    void router.push('/list');
    await flush();
    await router.push('/other');
    for (const f of finish) f();
    await flush();
    expect(router.currentRoute.value.location.path).toBe('/other');
    expect(router.currentRoute.value.data.get('list')).toBeUndefined();
    router.dispose();
  });

  it('control: a refresh settling after the commit patches', async () => {
    let land!: (v: unknown) => void;
    const router = makeRouter((_r, _l, _x, _s, ctx) => {
      ctx.revalidate(new Promise((resolve) => { land = resolve; }));
      return 'stale';
    });
    await router.isReady();
    await router.push('/list');
    expect(router.currentRoute.value.data.get('list')).toBe('stale');
    land('fresh');
    await flush();
    expect(router.currentRoute.value.data.get('list')).toBe('fresh');
    router.dispose();
  });
});
