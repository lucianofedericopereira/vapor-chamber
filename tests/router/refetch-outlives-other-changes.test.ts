// @vitest-environment happy-dom
/**
 * A query refetch lands unless a change it depends on replaced it: a refused navigation, a hash, a key no loader of its own reads, or another loader's key does not end it.
 * Why: a failure is an attempt that changes no data, and an attempt is undone only when it fails (owner, 2026-11-13 and 2026-11-27): a guard's refusal aborted the refetch, and a later unrelated change dropped its result, so the page kept the data of the query before.
 * Shows: a refetch for page=2 still lands after a guard refuses a navigation or redirects back to the page; after a hash or an unread key changes; after another loader's key starts a refetch of its own, which then runs both; a committed navigation still ends it.
 * See: src/router/engine.ts refetchAffected, log 36.F60.17
 */
import { describe, expect, it } from 'vitest';
import type { RouteRecord } from '@router/types';
import { makeRouter as fixtureRouter } from './fixture';

const ROWS: RouteRecord[] = [
  { name: 'shell', path: '/', parent: null, load: 'side:tags', query: { tag: {} } },
  { name: 'home', path: '/', parent: 'shell', component: 'Home' },
  { name: 'list', path: '/list', parent: 'shell', component: 'List', load: 'rows:list', query: { page: { type: 'int', default: 1 }, note: {} } },
  { name: 'other', path: '/other', parent: 'shell', component: 'Home' },
];

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** `rows:` reads `page`, `side:` reads `tag`, nothing reads `note`. While `hold` is set a load waits for `release`. */
function setup() {
  const held: Record<string, Array<() => void>> = { rows: [], side: [] };
  const box = { hold: false };
  const handler = (lane: 'rows' | 'side') => (_ref: string, loc: { query: Record<string, unknown> }) => {
    const v = `${lane}:${String(lane === 'rows' ? (loc.query.page ?? 1) : (loc.query.tag ?? '-'))}`;
    if (!box.hold) return v;
    return new Promise<string>((resolve) => held[lane].push(() => resolve(v)));
  };
  const router = fixtureRouter({
    routes: ROWS,
    loaders: {
      prefixes: { 'rows:': handler('rows'), 'side:': handler('side') },
      affects: (record: { name: string }, keys: readonly string[]) => keys.includes(record.name === 'shell' ? 'tag' : 'page'),
    } as never,
  });
  const release = (lane: 'rows' | 'side') => { for (const r of held[lane].splice(0)) r(); };
  /** On /list?page=1, then a held refetch for page=2. */
  const start = async () => {
    await router.isReady();
    await router.push('/list?page=1');
    box.hold = true;
    await router.push('/list?page=2');
  };
  return { router, release, start, box };
}

describe('a query refetch outlives what does not replace it', () => {
  it('lands after a guard refuses a navigation', async () => {
    const { router, release, start } = setup();
    router.beforeEach((to) => to.path !== '/other');
    await start();
    await router.push('/other');
    release('rows');
    await flush();
    expect(router.currentRoute.value.location.fullPath).toBe('/list?page=2');
    expect(router.currentRoute.value.data.get('list')).toBe('rows:2');
    expect(router.isLoading.value).toBe(false);
    router.dispose();
  });

  it('lands after a guard redirects back to the page on screen', async () => {
    const { router, release, start } = setup();
    router.beforeEach((to) => (to.path === '/other' ? '/list?page=2' : true));
    await start();
    await router.push('/other');
    release('rows');
    await flush();
    expect(router.currentRoute.value.data.get('list')).toBe('rows:2');
    router.dispose();
  });

  it('lands after the hash changes', async () => {
    const { router, release, start } = setup();
    await start();
    await router.push('/list?page=2#top');
    release('rows');
    await flush();
    expect(router.currentRoute.value.location.fullPath).toBe('/list?page=2#top');
    expect(router.currentRoute.value.data.get('list')).toBe('rows:2');
    router.dispose();
  });

  it('lands after a key no loader reads changes', async () => {
    const { router, release, start } = setup();
    await start();
    await router.push('/list?page=2&note=x');
    release('rows');
    await flush();
    expect(router.currentRoute.value.data.get('list')).toBe('rows:2');
    expect(router.isLoading.value).toBe(false);
    router.dispose();
  });

  it("another loader's key runs both loaders again, on the latest query", async () => {
    const { router, release, start } = setup();
    await start();
    await router.push('/list?page=2&tag=a');
    release('rows');
    release('side');
    await flush();
    expect(router.currentRoute.value.data.get('list')).toBe('rows:2');
    expect(router.currentRoute.value.data.get('shell')).toBe('side:a');
    expect(router.isLoading.value).toBe(false);
    router.dispose();
  });

  it('control: a navigation that commits still ends it', async () => {
    const { router, release, start, box } = setup();
    await start();
    box.hold = false;
    await router.push('/other');
    release('rows');
    await flush();
    expect(router.currentRoute.value.location.path).toBe('/other');
    expect(router.currentRoute.value.data.get('list')).toBeUndefined();
    router.dispose();
  });
});
