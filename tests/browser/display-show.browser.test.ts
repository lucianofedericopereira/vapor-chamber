/**
 * `data-vc-show` on real elements whose display comes from somewhere else: an author rule, an inline `display`, or an inline `display: none` the markup starts with.
 * Why: the binding set only `hidden`, which hides through the UA's `[hidden] { display: none }`, and any author `display` outranks it. An element styled `display: inline-flex` stayed visible while its field was falsy, and one authored `style="display:none"` (markup kept invisible until the script runs) never showed. Vue's v-show writes the inline display and keeps the element's own; vuejs/core#16565 fixed the same keep in Vapor's hydration.
 * Shows: hidden while falsy and shown while truthy in each case, the element's own inline display put back when shown, in a bound element and in a `data-vc-each` row; a plain element (control) as before.
 * See: log 36.F61.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createCommandBus } from '../../src/command-bus';
import { bindDisplay } from '../../src/page-bindings';
import { defineChamberStore } from '../../src/store/core';

type Box = { on: boolean; rows: Array<{ on: boolean }> };
const useBox = defineChamberStore('box', {
  state: (): Box => ({ on: false, rows: [{ on: false }] }),
  reducers: { set: (s: Box, on: boolean) => ({ on, rows: [{ on }] }) },
});

const CASES = [
  ['plain (control)', '', 'inline'],
  ['an author display rule', ' class="badge"', 'inline-flex'],
  ['an inline display', ' style="display: flex"', 'flex'],
  ['an inline display: none to start', ' style="display: none"', 'inline'],
] as const;

/** What the reader sees: visible or not, and the computed display when visible. */
const seen = (el: Element) => (el.checkVisibility() ? getComputedStyle(el).display : 'hidden');

afterEach(() => {
  document.body.innerHTML = '';
});

describe.each(CASES)('data-vc-show on an element with %s (real Chromium)', (_name, attrs, display) => {
  it('a bound element: hidden while falsy, shown with its own display while truthy', () => {
    document.body.innerHTML = `<style>.badge { display: inline-flex }</style><span id="x"${attrs} data-vc-show="box.on">x</span>`;
    const bus = createCommandBus();
    const box = useBox(bus);
    const unbind = bindDisplay(document.body, { bus });
    const el = document.getElementById('x')!;
    const got = [seen(el)];
    box.set(true);
    got.push(seen(el));
    box.set(false);
    got.push(seen(el));
    box.set(true);
    got.push(seen(el));
    expect(got).toEqual(['hidden', display, 'hidden', display]);
    unbind();
    box.$dispose();
  });

  it('a data-vc-each row: hidden while falsy, shown with its own display while truthy', () => {
    document.body.innerHTML = `<style>.badge { display: inline-flex }</style><div data-vc-each="box.rows"><template><p><span${attrs} data-vc-show="on">x</span></p></template></div>`;
    const bus = createCommandBus();
    const box = useBox(bus);
    const unbind = bindDisplay(document.body, { bus });
    const el = () => document.querySelector('[data-vc-show]')!;
    const got = [seen(el())];
    box.set(true);
    got.push(seen(el()));
    expect(got).toEqual(['hidden', display]);
    unbind();
    box.$dispose();
  });
});
