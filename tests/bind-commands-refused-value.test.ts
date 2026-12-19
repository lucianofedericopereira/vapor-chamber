// @vitest-environment happy-dom
/**
 * `bindCommands` on a form control: a send that fails leaves the control as if the change never happened.
 * Why: the control's new value is the change shown before the server answers (the optimistic pattern: show, send, go back on a failure; decisions 2026-11-13, 2026-11-27). On the no-Vue path nothing else holds the old value, so a failed `<select>` kept showing the refused choice while the page's state held the old one. Vue 3.6.0-rc.20 fixed the same shape for a Vapor `<select v-model>` (28cd5c873).
 * Shows: a select, a checkbox, a text input and a radio group go back to the last value the bus confirmed (the value at bind, or the last success's); the error state stays; an older failure with a newer send in flight leaves the newer value; controls: a success keeps the new value, and the Vue directive path, where `v-model` owns the value, is left alone.
 * See: log 36.F63.2, .probes/rc20/side-bindings.md F5.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _mountCommand, bindCommands } from '../src/command-binding';
import { createAsyncCommandBus } from '../src/command-bus';

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };

function page(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

/** A bus whose `pick` fails for the payloads in `refused`. */
function busRefusing(...refused: unknown[]) {
  const bus = createAsyncCommandBus({ retry: false });
  bus.register('pick', async (cmd) => {
    if (refused.includes(cmd.payload)) throw new Error('Out of stock.');
    return cmd.payload;
  });
  return bus;
}

const choose = (el: HTMLInputElement | HTMLSelectElement, value: string, event = 'change') => {
  el.value = value;
  el.dispatchEvent(new Event(event));
};

afterEach(() => { document.body.innerHTML = ''; });

describe('bindCommands: a failed send leaves the control as it was', () => {
  it('a select goes back to its value at bind', async () => {
    const root = page('<select data-vc-command="pick"><option value="a" selected>a</option><option value="b">b</option></select>');
    bindCommands(root, { bus: busRefusing('b') });
    const select = root.querySelector('select')!;
    choose(select, 'b');
    await settle();
    expect({ value: select.value, state: select.getAttribute('data-vc-state') }).toEqual({ value: 'a', state: 'error' });
  });

  it('a checkbox goes back to unchecked', async () => {
    const root = page('<input type="checkbox" data-vc-command="pick">');
    bindCommands(root, { bus: busRefusing(true) });
    const box = root.querySelector('input')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await settle();
    expect(box.checked).toBe(false);
  });

  it('a text input goes back to its value at bind', async () => {
    const root = page('<input data-vc-command="pick" value="2">');
    bindCommands(root, { bus: busRefusing('99') });
    const input = root.querySelector('input')!;
    choose(input, '99', 'input');
    await settle();
    expect(input.value).toBe('2');
  });

  it('a radio group goes back to the radio that was checked', async () => {
    const root = page('<input type="radio" name="size" value="s" data-vc-command="pick" checked><input type="radio" name="size" value="m" data-vc-command="pick">');
    bindCommands(root, { bus: busRefusing('m') });
    const [s, m] = root.querySelectorAll('input');
    m.checked = true;
    m.dispatchEvent(new Event('change'));
    await settle();
    expect([s.checked, m.checked]).toEqual([true, false]);
  });

  it('after a success, a failure goes back to the value that succeeded', async () => {
    const root = page('<select data-vc-command="pick"><option value="a" selected>a</option><option value="b">b</option><option value="c">c</option></select>');
    bindCommands(root, { bus: busRefusing('c') });
    const select = root.querySelector('select')!;
    choose(select, 'b');
    await settle();
    choose(select, 'c');
    await settle();
    expect(select.value).toBe('b');
  });

  it('an older failure with a newer send in flight leaves the newer value', async () => {
    const bus = createAsyncCommandBus({ retry: false });
    let release!: () => void;
    bus.register('pick', async (cmd) => {
      if (cmd.payload === 'b') { await new Promise<void>((r) => { release = r; }); throw new Error('Out of stock.'); }
      return cmd.payload;
    });
    const root = page('<select data-vc-command="pick"><option value="a" selected>a</option><option value="b">b</option><option value="c">c</option></select>');
    bindCommands(root, { bus });
    const select = root.querySelector('select')!;
    choose(select, 'b');
    choose(select, 'c');
    await settle();
    release();
    await settle();
    expect(select.value).toBe('c');
  });

  it('a radio group goes back to the radio whose send succeeded last, whichever radio fails', async () => {
    // `xl` is in the group and not bound: it holds no state to update.
    const root = page('<input type="radio" name="size" value="s" data-vc-command="pick" checked><input type="radio" name="size" value="m" data-vc-command="pick"><input type="radio" name="size" value="l" data-vc-command="pick"><input type="radio" name="size" value="xl">');
    bindCommands(root, { bus: busRefusing('l') });
    const [s, m, l, xl] = root.querySelectorAll('input');
    m.checked = true;
    m.dispatchEvent(new Event('change'));
    await settle();
    l.checked = true;
    l.dispatchEvent(new Event('change'));
    await settle();
    expect([s.checked, m.checked, l.checked, xl.checked]).toEqual([false, true, false, false]);
  });

  it('a radio with no name, none checked at bind, goes back to unchecked', async () => {
    const root = page('<input type="radio" value="m" data-vc-command="pick">');
    bindCommands(root, { bus: busRefusing('m') });
    const m = root.querySelector('input')!;
    m.checked = true;
    m.dispatchEvent(new Event('change'));
    await settle();
    expect(m.checked).toBe(false);
  });

  it('an older success landing after a newer one does not become the value to go back to', async () => {
    const bus = createAsyncCommandBus({ retry: false });
    let release!: () => void;
    bus.register('pick', async (cmd) => {
      if (cmd.payload === 'b') await new Promise<void>((r) => { release = r; });
      if (cmd.payload === 'd') throw new Error('Out of stock.');
      return cmd.payload;
    });
    const root = page('<select data-vc-command="pick"><option value="a" selected>a</option><option value="b">b</option><option value="c">c</option><option value="d">d</option></select>');
    bindCommands(root, { bus });
    const select = root.querySelector('select')!;
    choose(select, 'b');
    choose(select, 'c');
    await settle();
    release();
    await settle();
    choose(select, 'd');
    await settle();
    expect(select.value).toBe('c');
  });

  it('control: a success keeps the new value', async () => {
    const root = page('<select data-vc-command="pick"><option value="a" selected>a</option><option value="b">b</option></select>');
    bindCommands(root, { bus: busRefusing() });
    const select = root.querySelector('select')!;
    choose(select, 'b');
    await settle();
    expect({ value: select.value, state: select.getAttribute('data-vc-state') }).toEqual({ value: 'b', state: null });
  });

  describe('after the binding gave up waiting (its 30 s timeout), the late result decides', () => {
    afterEach(() => { vi.useRealTimers(); });

    /** A select whose `b` answers after 31 s, ok or not, and whose `c` fails at once; `unbind` before `b` lands when asked. */
    async function late(ok: boolean, unbindFirst = false): Promise<HTMLSelectElement> {
      vi.useFakeTimers();
      const bus = createAsyncCommandBus({ retry: false });
      bus.register('pick', async (cmd) => {
        if (cmd.payload === 'c') throw new Error('Out of stock.');
        await new Promise((r) => setTimeout(r, 31_000));
        if (!ok) throw new Error('Out of stock.');
        return cmd.payload;
      });
      const root = page('<select data-vc-command="pick"><option value="a" selected>a</option><option value="b">b</option><option value="c">c</option></select>');
      const unbind = bindCommands(root, { bus });
      const select = root.querySelector('select')!;
      choose(select, 'b');
      await vi.advanceTimersByTimeAsync(30_001);
      if (unbindFirst) unbind();
      await vi.advanceTimersByTimeAsync(1_000);
      return select;
    }

    it('a late failure goes back', async () => {
      expect((await late(false)).value).toBe('a');
    });

    it('a late success keeps, and is what a later failure goes back to', async () => {
      const select = await late(true);
      const kept = select.value;
      choose(select, 'c');
      await vi.advanceTimersByTimeAsync(10);
      expect([kept, select.value]).toEqual(['b', 'b']);
    });

    it('a late failure after unbind leaves the control alone', async () => {
      expect((await late(false, true)).value).toBe('b');
    });
  });

  it('control: the directive path, whose v-model owns the value, is left alone', async () => {
    const root = page('<select><option value="a" selected>a</option><option value="b">b</option></select>');
    const select = root.querySelector('select')!;
    const bus = busRefusing('b');
    _mountCommand(select, 'pick', undefined, undefined, () => bus);
    choose(select, 'b');
    await settle();
    expect({ value: select.value, state: select.getAttribute('data-vc-state') }).toEqual({ value: 'b', state: 'error' });
  });
});
