/**
 * A seed is each page's own: seedStores on a shared store does not cross to the other tabs, whether it runs before or after the store exists.
 * Why: seedStores built its own { action: '$seeded' } object while the store's write tests one marker by identity, so a seed given to a store that already existed crossed as a tab state and overwrote another tab's live cart; seeded before the store existed, it did not.
 * Shows: tab A adds 'milk'; tab B is created and seeded with the server's ['server'] before or after; tab A keeps ['milk'] in both orders.
 * See: src/ssr.ts seedStores, src/applied-remotely.ts _SEEDED, log 36.F60.15
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCommandBus } from '../src/command-bus';
import { defineChamberStore } from '../src/store';
import { shareTabs } from '../src/store-share';
import { seedStores } from '../src/ssr';
import { traffic } from './tabs-quiet';

type Cart = { items: string[] };
const reducers = { add: (s: Cart, item: string) => ({ items: [...s.items, item] }) };
const closers: Array<() => void> = [];
beforeEach(() => { vi.stubGlobal('window', {}); });
afterEach(() => { while (closers.length) closers.pop()!(); vi.unstubAllGlobals(); });
const net = traffic();
afterEach(() => net.close());
let n = 0;
function tab(name: string, seed?: { before?: Cart; after?: Cart }) {
  const bus = createCommandBus();
  if (seed?.before) seedStores(bus, { cart: seed.before });
  const cart = defineChamberStore('cart', { state: (): Cart => ({ items: [] }), reducers, share: shareTabs(name) })(bus);
  if (seed?.after) seedStores(bus, { cart: seed.after });
  closers.push(() => cart.$dispose());
  return cart;
}

describe('a seed is each page\'s own', () => {
  it('seeded BEFORE the store exists: the other tab keeps its state', async () => {
    const name = `seed-${n++}`; net.watch(name);
    const a = tab(name); a.add('milk'); await net.settle();
    const b = tab(name, { before: { items: ['server'] } }); await net.settle();
    expect(a.state.value).toEqual({ items: ['milk'] });
    expect(b.state.value).toEqual({ items: ['milk'] });
  });
  it('seeded AFTER the store exists: the same outcome expected', async () => {
    const name = `seed-${n++}`; net.watch(name);
    const a = tab(name); a.add('milk'); await net.settle();
    const b = tab(name, { after: { items: ['server'] } }); await net.settle();
    expect(a.state.value).toEqual({ items: ['milk'] });
    expect(b.state.value).toEqual({ items: ['milk'] });
  });
});
