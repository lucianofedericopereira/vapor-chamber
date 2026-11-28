/**
 * Each optimistic write is its own attempt: a refused one goes back to the prior state even when a later write was already confirmed.
 * Why: the owner's model (decisions 2026-11-13): add a coffee, the cart and price show it; no stock and it goes back. The rollback kept every remotely applied step's recorded state, and a later item confirmed with a plain ok held a state computed on top of the refused one, so the refused coffee stayed in the cart.
 * Shows: add(1) then add(2) over httpTransport; the server confirms 2 with a plain ok, then refuses 1 (409): the cart is [2]. Control: 2 not yet confirmed when 1 fails, the same [2]. A state the server set (answer, stores) is still kept: tests/store-declared-by-server.test.ts.
 * See: src/store-base.ts inverse.undo, log 36.F60.16
 */
import { describe, expect, it } from 'vitest';
import type { Accepted } from '../src/accepted';
import { type CommandResult, createAsyncCommandBus } from '../src/command-bus';
import { defineChamberStore } from '../src/store';
import { httpTransport } from '../src/transports';

type Cart = { items: number[] };
const state = (): Cart => ({ items: [] });
const reducers = { add: (s: Cart, n: number) => ({ items: [...s.items, n] }) };
const doneOf = async (r: CommandResult | Promise<CommandResult>): Promise<CommandResult> => ((await r).value as Accepted).done;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('optimistic over httpTransport, no answer mapping', () => {
  it('A fails after a later B was confirmed: A is still rolled back', async () => {
    const pending: Array<{ body: any; answer: (v: unknown) => void }> = [];
    const post = (_url: string, body: any) => new Promise((answer) => pending.push({ body, answer }));
    const bus = createAsyncCommandBus({ retry: false, transport: { 'cart*': httpTransport({ endpoint: '/vc', httpClient: { post } as never }) } as never });
    const cart = defineChamberStore('cart', { state, reducers, optimistic: true })(bus);
    const a = cart.add(1);
    const b = cart.add(2);
    await tick();
    expect(cart.state.value.items).toEqual([1, 2]);
    expect(pending).toHaveLength(2);
    // B confirmed first, plain ok with no state.
    pending[1]!.answer({ ok: true, status: 200, data: {}, headers: {} });
    expect((await doneOf(b)).ok).toBe(true);
    // A refused.
    pending[0]!.answer({ ok: true, status: 200, data: { problem: { status: 409, code: 'out-of-stock', detail: 'no' } }, headers: {} });
    expect((await doneOf(a)).ok).toBe(false);
    await tick();
    expect(cart.state.value.items).toEqual([2]);
    bus.dispose();
  });
  it('control: B not yet confirmed when A fails', async () => {
    const pending: Array<{ body: any; answer: (v: unknown) => void }> = [];
    const post = (_url: string, body: any) => new Promise((answer) => pending.push({ body, answer }));
    const bus = createAsyncCommandBus({ retry: false, transport: { 'cart*': httpTransport({ endpoint: '/vc', httpClient: { post } as never }) } as never });
    const cart = defineChamberStore('cart', { state, reducers, optimistic: true })(bus);
    const a = cart.add(1);
    cart.add(2);
    await tick();
    pending[0]!.answer({ ok: true, status: 200, data: { problem: { status: 409, code: 'out-of-stock', detail: 'no' } }, headers: {} });
    expect((await doneOf(a)).ok).toBe(false);
    await tick();
    expect(cart.state.value.items).toEqual([2]);
    bus.dispose();
  });
});
