/**
 * The library's testing entry (src/vitest.ts) under vc-test.
 * Why: tests/vitest-entry.test.ts pins the entry on Vitest; this file pins the
 * same contract when vc-test is the runner, so the vendored `vitest` module
 * cannot pass by being ignored.
 * Shows: the setup registered the matchers, the shared bus is a real tapped
 * bus fresh per test, a dispatch reads through the bus matchers, the plugin
 * provided the exclusions, and the `bus` fixture is a bus of its own.
 *
 * Optional: it is a contract check on the runner, not coverage of the library,
 * so it runs only with `VC_TEST_INTEGRATION=1`. Run it under either runner:
 *
 *     VC_TEST_INTEGRATION=1 node scripts/vc-test/cli.mjs run tests/vc-test-integration.test.ts
 *     VC_TEST_INTEGRATION=1 npx vitest run tests/vc-test-integration.test.ts
 */
import { describe, expect, inject, it } from 'vitest';
import { getCommandBus } from '../src/chamber';
import { inspectBus } from '../src/command-bus';
import { test as vcTest } from '../src/vitest';

const whenRequested = process.env.VC_TEST_INTEGRATION === '1' ? describe : describe.skip;

whenRequested('the testing entry under vc-test', () => {
  it('registered the matchers and installed a real tapped shared bus', () => {
    const bus = getCommandBus();
    // A real bus carries the inspect symbol; the entry's tap adds one hook.
    expect(Object.getOwnPropertySymbols(bus).map((s) => s.description)).toContain('vapor-chamber:inspect');
    expect(inspectBus(bus).afterHookCount).toBe(1);
    bus.register('cartAdd', () => 1);
    bus.dispatch('cartAdd', { id: 1 }, { qty: 2 });
    expect(bus).toHaveBeenDispatchedWith('cartAdd', { qty: 2 });
  });

  it('gave the plugin its shared-bus exclusions through inject()', () => {
    const provided = (inject as (key: string) => { exclude?: string[] } | undefined)('vaporChamber');
    expect(Array.isArray(provided?.exclude)).toBe(true);
    expect(provided?.exclude?.length).toBe(2);
  });
});

whenRequested('freshness across tests', () => {
  let first: object | undefined;

  it('first test: the shared bus records a dispatch', () => {
    const bus = getCommandBus();
    first = bus;
    bus.register('cartAdd', () => 1);
    bus.dispatch('cartAdd', { id: 1 }, { qty: 1 });
    expect(bus).toHaveBeenDispatchedWith('cartAdd', { qty: 1 });
  });

  it('second test: a different bus, with nothing recorded', () => {
    const bus = getCommandBus();
    expect(bus).not.toBe(first);
    expect(bus.hasHandler('cartAdd')).toBe(false);
  });
});

whenRequested('the fixtures', () => {
  vcTest('bus is a tapped bus of its own, not the shared one', ({ bus }) => {
    expect(bus).not.toBe(getCommandBus());
    bus.register('cartAdd', () => 2);
    bus.dispatch('cartAdd', { id: 2 }, { qty: 3 });
    expect(bus).toHaveBeenDispatchedWith('cartAdd', { qty: 3 });
  });
});
