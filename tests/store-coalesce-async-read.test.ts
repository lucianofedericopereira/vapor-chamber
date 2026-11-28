/**
 * A coalesced store with an async saved state replays a write made before the read lands onto the saved state, and saves that.
 * Why: the replay set the saved state, then the coalesce flush still queued wrote its pending state, computed from state(), over it: the saved items were lost and that loss was saved.
 * Shows: saved [7,8], add(1) a microtask before the read lands: the state and the last save are [7,8,1]; the same without coalesce.
 * See: src/store-persist.ts, src/store-base.ts land, log 36.F60.15
 */
import { describe, expect, it } from 'vitest';
import { createCommandBus } from '../src/command-bus';
import { defineChamberStore } from '../src/store/core';
import { saveTo } from '../src/store-persist';

type Cart = { items: number[] };
const state = (): Cart => ({ items: [] });
const reducers = { add: (s: Cart, n: number) => ({ items: [...s.items, n] }) };

describe('coalesce + async persist', () => {
  it('a write made in the microtask before the read lands is replayed, not lost', async () => {
    const sets: string[] = [];
    const storage = { getItem: async () => '{"items":[7,8]}', setItem: async (_k: string, v: string) => { sets.push(v); } };
    const cart = defineChamberStore('cart', { state, reducers, coalesce: true, persist: saveTo({ key: 'k', storage }) })(createCommandBus());
    await null; // e.g. code after an await at startup
    cart.add(1);
    await cart.$ready;
    await new Promise((r) => setTimeout(r, 0));
    expect(cart.state.value.items).toEqual([7, 8, 1]);
    expect(sets.at(-1)).toBe('{"items":[7,8,1]}');
    cart.$dispose();
  });
  it('control: the same without coalesce', async () => {
    const sets: string[] = [];
    const storage = { getItem: async () => '{"items":[7,8]}', setItem: async (_k: string, v: string) => { sets.push(v); } };
    const cart = defineChamberStore('cart', { state, reducers, persist: saveTo({ key: 'k', storage }) })(createCommandBus());
    await null;
    cart.add(1);
    await cart.$ready;
    await new Promise((r) => setTimeout(r, 0));
    expect(cart.state.value.items).toEqual([7, 8, 1]);
    cart.$dispose();
  });
});
