// Workload for scripts/ab/ab.mjs (log 36.F61): the tickets array `_stepped` builds per dispatch
// when a step hands a ticket, `[]` and a push (A) against `[t]` (B). V8 13.6 gives the first a
// 17-slot backing store, the second 1 slot, and two tickets cost B two allocations. Rows:
// one_ticket, the outbox example's bus (async, `idempotent` on `order*`, examples/snippets/
// feature-outbox.ts) with handlers in place of the transport; two_tickets, the same with `cache`
// too; sync_cache, `cache` on the sync bus. Each mixes covered and uncovered actions (V8-RULES 13)
// over 64 targets; `ttl: 0` makes every covered call a miss, so each opens its ticket and the
// stores stay bounded. bare_row is the control, a bus with no plugin (no `_stepped`), and
// async_control the async control (TESTING_PROCEDURE step 2).
import { cache, createAsyncCommandBus, createCommandBus, idempotent } from '__DIST__/index.js';

const handlers = (bus) => {
  bus.register('orderAdd', (cmd) => cmd.target + 1);
  bus.register('orderPay', (cmd) => cmd.target + 2);
  bus.register('cartAdd', (cmd) => cmd.target + 3);
  bus.register('cartView', (cmd) => cmd.target + 4);
  return bus;
};
const one = handlers(createAsyncCommandBus({ retry: false }));
one.use(idempotent({ actions: ['order*'], ttl: 0 }));
const two = handlers(createAsyncCommandBus({ retry: false }));
two.use(idempotent({ actions: ['order*'], ttl: 0 }));
two.use(cache({ actions: ['order*'], ttl: 0 }));
const syncBus = handlers(createCommandBus());
syncBus.use(cache({ actions: ['order*'], ttl: 0 }));
const bare = createCommandBus();
bare.register('cartAdd', (cmd) => cmd.target + 3);

const ACTIONS = ['orderAdd', 'cartAdd', 'orderPay', 'cartView'];

export const ASYNC = true;
export const N = { one_ticket: 50_000, two_tickets: 50_000, sync_cache: 200_000, bare_row: 200_000, async_control: 50_000 };
export const one_ticket = async (n) => { let s = 0; for (let i = 0; i < n; i++) s += (await one.dispatch(ACTIONS[i & 3], i & 63)).value; return s; };
export const two_tickets = async (n) => { let s = 0; for (let i = 0; i < n; i++) s += (await two.dispatch(ACTIONS[i & 3], i & 63)).value; return s; };
export const sync_cache = async (n) => { let s = 0; for (let i = 0; i < n; i++) s += syncBus.dispatch(ACTIONS[i & 3], i & 63).value; return s; };
export const bare_row = async (n) => { let s = 0; for (let i = 0; i < n; i++) s += bare.dispatch('cartAdd', i & 63).value; return s; };
const step = async (t) => t + 1;
export const async_control = async (n) => { let s = 0; for (let i = 0; i < n; i++) s += await step(i & 63); return s; };

// Self-check (TESTING_PROCEDURE step 4): each row's covered calls really miss and open a ticket.
// A covered repeat of one target, twice: with `ttl: 0` both run the handler, so a hit would show
// as one run. And the sums must match across arms.
export const check = async () => {
  let runs = 0;
  const probe = createAsyncCommandBus({ retry: false });
  probe.register('orderAdd', (cmd) => { runs++; return cmd.target; });
  probe.use(idempotent({ actions: ['order*'], ttl: 0 }));
  probe.use(cache({ actions: ['order*'], ttl: 0 }));
  await probe.dispatch('orderAdd', 1);
  await probe.dispatch('orderAdd', 1);
  if (runs !== 2) throw new Error(`step-tickets: a covered repeat was answered from a store (${runs} runs)`);
  return [await one_ticket(64), await two_tickets(64), await sync_cache(64), await bare_row(64), await async_control(64)];
};
