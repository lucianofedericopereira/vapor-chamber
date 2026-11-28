/**
 * A coalesced store saves a write made in the same tick as its $dispose, as a plain store does.
 * Why: persist promises to save after any of the store's writes; with coalesce the write was still pending when $dispose ran, and it was never saved (an "add, then navigate away" lost the item).
 * Shows: on both runtimes, add(1) then $dispose() saves {"items":[1]} with and without coalesce.
 * See: src/store-base.ts $dispose, docs/store.md "persist", log 36.F60.15
 */
import { describe, expect, it } from 'vitest';
import { createCommandBus } from '../src/command-bus';
import { defineChamberStore as defineVue } from '../src/store';
import { defineChamberStore as defineCore } from '../src/store/core';
import { saveTo } from '../src/store-persist';

type Cart = { items: number[] };
const state = (): Cart => ({ items: [] });
const reducers = { add: (s: Cart, n: number) => ({ items: [...s.items, n] }) };
function memory() {
  const data = new Map<string, string>(); const sets: string[] = [];
  return { data, sets, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { sets.push(v); data.set(k, v); } };
}
for (const [rt, def] of [['vue', defineVue], ['core', defineCore]] as const) {
  describe(rt, () => {
    it('plain store: a write then $dispose in the same tick is saved', async () => {
      const storage = memory();
      const cart = (def as typeof defineCore)('cart', { state, reducers, persist: saveTo({ key: 'k', storage }) })(createCommandBus());
      cart.add(1); cart.$dispose();
      await new Promise((r) => setTimeout(r, 0));
      expect(storage.sets).toEqual(['{"items":[1]}']);
    });
    it('coalesce store: a write then $dispose in the same tick is saved too', async () => {
      const storage = memory();
      const cart = (def as typeof defineCore)('cart', { state, reducers, coalesce: true, persist: saveTo({ key: 'k', storage }) })(createCommandBus());
      cart.add(1); cart.$dispose();
      await new Promise((r) => setTimeout(r, 0));
      expect(storage.sets).toEqual(['{"items":[1]}']);
    });
  });
}
