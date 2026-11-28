/**
 * An optimistic store with an async saved state rolls a refused write back to the saved state, not to state().
 * Why: a failure is an attempt that changes no data (decisions 2026-11-13): the replay of the saved read wrote the state directly, so the ring still held steps relative to state(), and a refused add rolled the cart back to empty and saved that.
 * Shows: saved [7,8]; add(1) before the read lands; the read lands ([7,8,1]); the server refuses the add: the state and the last save are [7,8].
 * See: src/store-persist.ts, src/store-base.ts inverse.undo, log 36.F60.15
 */
import { describe, expect, it } from 'vitest';
import type { Accepted } from '../src/accepted';
import { type CommandResult, createAsyncCommandBus } from '../src/command-bus';
import { seedStores } from '../src/ssr';
import { _UNDO_RING } from '../src/store-base';
import { defineChamberStore } from '../src/store/core';
import { saveTo } from '../src/store-persist';
import { defineTransport, httpTransport } from '../src/transports';

type Cart = { items: number[] };
const state = (): Cart => ({ items: [] });
const reducers = { add: (s: Cart, n: number) => ({ items: [...s.items, n] }) };
const doneOf = async (r: CommandResult | Promise<CommandResult>): Promise<CommandResult> => ((await r).value as Accepted).done;
const tick = () => new Promise((r) => setTimeout(r, 0));

function later(saved: string | null) {
  const sets: string[] = [];
  let land!: () => void;
  const read = new Promise<string | null>((r) => { land = () => r(saved); });
  return { sets, land, getItem: () => read, setItem: async (_k: string, v: string) => { sets.push(v); } };
}

describe('optimistic + async persist', () => {
  it('a failure after the saved read landed rolls back to the saved state, not to state()', async () => {
    const waiting: Array<(r: { ok: boolean; value?: unknown; error?: Error }) => void> = [];
    const t = defineTransport(() => new Promise((answer) => waiting.push(answer as never)));
    const bus = createAsyncCommandBus({ retry: false, transport: { 'cart*': t } as never });
    const storage = later('{"items":[7,8]}');
    const cart = defineChamberStore('cart', { state, reducers, optimistic: true, persist: saveTo({ key: 'k', storage }) })(bus);
    const r = cart.add(1);
    await tick();
    expect(cart.state.value.items).toEqual([1]);
    storage.land();
    await tick();
    expect(cart.state.value.items).toEqual([7, 8, 1]); // replayed on the saved state
    waiting[0]!({ ok: false, error: new Error('refused') });
    expect((await doneOf(r)).ok).toBe(false);
    await tick();
    // Expected: the refused add is taken back from the saved state.
    expect(cart.state.value.items).toEqual([7, 8]);
    expect(storage.sets.at(-1)).toBe('{"items":[7,8]}');
    cart.$dispose();
    bus.dispose();
  });

  // The ring replays its held steps from the saved state as persist's own replay does: a reducer's
  // step runs again, a state set from outside is kept, an undone step is skipped.
  it('a command the server confirmed before the read landed is replayed onto the saved state, not frozen', async () => {
    const pending: Array<(v: unknown) => void> = [];
    const post = () => new Promise((answer) => pending.push(answer));
    const bus = createAsyncCommandBus({ retry: false, transport: { 'cart*': httpTransport({ endpoint: '/vc', httpClient: { post } as never }) } as never });
    const storage = later('{"items":[7,8]}');
    const cart = defineChamberStore('cart', { state, reducers, optimistic: true, persist: saveTo({ key: 'k', storage }) })(bus);
    const r = cart.add(1);
    await tick();
    pending[0]!({ ok: true, status: 200, data: {}, headers: {} });
    expect((await doneOf(r)).ok).toBe(true);
    storage.land();
    await tick();
    expect(cart.state.value.items).toEqual([7, 8, 1]);
    expect(storage.sets.at(-1)).toBe('{"items":[7,8,1]}');
    cart.$dispose();
    bus.dispose();
  });

  it('an add refused before the read landed stays out once it lands', async () => {
    const waiting: Array<(r: { ok: boolean; error?: Error }) => void> = [];
    const bus = createAsyncCommandBus({ retry: false, transport: { 'cart*': defineTransport(() => new Promise((answer) => waiting.push(answer as never))) } as never });
    const storage = later('{"items":[7,8]}');
    const cart = defineChamberStore('cart', { state, reducers, optimistic: true, persist: saveTo({ key: 'k', storage }) })(bus);
    const r = cart.add(1);
    await tick();
    waiting[0]!({ ok: false, error: new Error('refused') });
    expect((await doneOf(r)).ok).toBe(false);
    expect(cart.state.value.items).toEqual([]);
    storage.land();
    await tick();
    expect(cart.state.value.items).toEqual([7, 8]);
    cart.$dispose();
    bus.dispose();
  });

  it("a server's seed given before the read landed wins over the saved state, as seedStores says", async () => {
    const bus = createAsyncCommandBus({ retry: false, transport: { 'cart*': defineTransport(() => new Promise(() => {})) } as never });
    const storage = later('{"items":[7,8]}');
    const cart = defineChamberStore('cart', { state, reducers, optimistic: true, persist: saveTo({ key: 'k', storage }) })(bus);
    seedStores(bus, { cart: { items: [5] } });
    storage.land();
    await tick();
    expect(cart.state.value.items).toEqual([5]);
    cart.$dispose();
    bus.dispose();
  });

  it('with more writes before the read than the ring holds, persist replays every write itself', async () => {
    const bus = createAsyncCommandBus({ retry: false, transport: { 'cart*': defineTransport(() => new Promise(() => {})) } as never });
    const storage = later('{"items":[7,8]}');
    const cart = defineChamberStore('cart', { state, reducers, optimistic: true, persist: saveTo({ key: 'k', storage }) })(bus);
    const n = _UNDO_RING + 1;
    for (let i = 0; i < n; i++) cart.add(i);
    await tick();
    storage.land();
    await tick();
    expect(cart.state.value.items).toHaveLength(n + 2);
    expect(cart.state.value.items.slice(0, 3)).toEqual([7, 8, 0]);
    cart.$dispose();
    bus.dispose();
  });
});
