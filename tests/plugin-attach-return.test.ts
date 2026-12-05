/**
 * What `use()` does with a plugin's `attach(bus)` return on the sync, async and test buses: it runs a returned function at uninstall, and nothing else.
 * Why: a plugin written in plain JavaScript, as on a no-build page with an IIFE, can return a value by accident (`attach: (bus) => (state.bus = bus)` returns the bus). The remover then threw `TypeError: detach is not a function` after it had already taken the plugin out. Vue 3.6.0-rc.18 fixed the same shape for a Vapor directive's return (vuejs/core#16557).
 * Shows: a returned function runs once at uninstall; a returned object, number, string or boolean is ignored, the remover does not throw, and the plugin is out.
 * See: log 36.F61.
 */
import { describe, expect, it } from 'vitest';
import { type BaseBus, type PluginParts, createAsyncCommandBus, createCommandBus, inspectBus } from '../src/command-bus';
import { createTestBus } from '../src/testing';

const BUSES: Array<[string, () => BaseBus]> = [
  ['sync', () => createCommandBus()],
  ['async', () => createAsyncCommandBus({ retry: false })],
  ['test', () => createTestBus({ passthroughHandlers: true })],
];
const plugins = (bus: BaseBus) => ('inspect' in bus && typeof bus.inspect === 'function' ? (bus.inspect() as { plugins: unknown[] }).plugins : inspectBus(bus).plugins);

describe.each(BUSES)('attach() return on the %s bus', (_name, make) => {
  it('a returned function runs once at uninstall', () => {
    const bus = make();
    let runs = 0;
    const off = bus.use({ attach: () => () => { runs++; }, settled() {} });
    expect(runs).toBe(0);
    off();
    off();
    expect(runs).toBe(1);
  });

  it.each([['the bus', 'bus'], ['an object', {}], ['a number', 1], ['a string', 'x'], ['true', true], ['a promise (an async attach)', 'promise']])('%s returned is not run at uninstall', (_label, value) => {
    const bus = make();
    const p = { attach: (b: BaseBus) => (value === 'bus' ? b : value === 'promise' ? Promise.resolve() : value), settled() {} } as unknown as PluginParts;
    const off = bus.use(p);
    expect(plugins(bus)).toHaveLength(1);
    expect(() => off()).not.toThrow();
    expect(plugins(bus)).toHaveLength(0);
  });
});
