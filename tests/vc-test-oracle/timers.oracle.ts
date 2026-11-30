/**
 * The fake clock under both runners.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
});

describe('fake timers', () => {
  it('passes: timers fire in due order, ties in creation order', () => {
    vi.useFakeTimers({ now: 0 });
    const fired: string[] = [];
    setTimeout(() => fired.push('b'), 20);
    setTimeout(() => fired.push('a'), 10);
    setTimeout(() => fired.push('c'), 20);
    vi.advanceTimersByTime(19);
    expect(fired).toEqual(['a']);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['a', 'b', 'c']);
  });
  it('passes: a timer set during an advance fires in the same advance', () => {
    vi.useFakeTimers({ now: 0 });
    const fired: number[] = [];
    setTimeout(() => {
      fired.push(Date.now());
      setTimeout(() => fired.push(Date.now()), 5);
    }, 5);
    vi.advanceTimersByTime(10);
    expect(fired).toEqual([5, 10]);
  });
  it('passes: setTimeout 0 fires on an advance of 0', () => {
    vi.useFakeTimers();
    let ran = false;
    setTimeout(() => {
      ran = true;
    }, 0);
    vi.advanceTimersByTime(0);
    expect(ran).toBe(true);
  });
  it('passes: an interval repeats, and clearing it stops it', () => {
    vi.useFakeTimers();
    let n = 0;
    const id = setInterval(() => {
      n++;
      if (n === 3) clearInterval(id);
    }, 10);
    vi.advanceTimersByTime(100);
    expect(n).toBe(3);
  });
  it('passes: Date and setSystemTime follow the clock', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    expect(new Date().toISOString()).toBe('2026-01-01T00:00:00.000Z');
    vi.advanceTimersByTime(1000);
    expect(Date.now()).toBe(Date.parse('2026-01-01T00:00:01Z'));
    vi.setSystemTime(0);
    expect(Date.now()).toBe(0);
  });
  it('passes: advanceTimersByTimeAsync settles promise chains between timers', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    setTimeout(async () => {
      await Promise.resolve();
      await Promise.resolve();
      seen.push('chain');
      setTimeout(() => seen.push('after'), 10);
    }, 10);
    await vi.advanceTimersByTimeAsync(20);
    expect(seen).toEqual(['chain', 'after']);
  });
  it('passes: runAllTimersAsync and getTimerCount', async () => {
    vi.useFakeTimers();
    setTimeout(() => {}, 100);
    setTimeout(() => {}, 200);
    expect(vi.getTimerCount()).toBe(2);
    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('FAILS: a timer not yet due has not fired', () => {
    vi.useFakeTimers();
    let ran = false;
    setTimeout(() => {
      ran = true;
    }, 100);
    vi.advanceTimersByTime(99);
    expect(ran).toBe(true);
  });
  it('passes: refresh() keeps the timer order (Vitest #12103)', async () => {
    vi.useFakeTimers({ now: 0 });
    const fired: string[] = [];
    const add = (name: string, delay: number) => setTimeout(() => fired.push(`${name}@${Date.now()}`), delay);
    const a = add('a', 100);
    add('b', 110);
    add('c', 120);
    add('d', 130);
    vi.advanceTimersByTime(50);
    a.refresh();
    await vi.runAllTimersAsync();
    expect(fired).toEqual(['b@110', 'c@120', 'd@130', 'a@150']);
  });
  it('passes: a timer that throws does not stop the others; the advance raises its error at the end', () => {
    vi.useFakeTimers({ now: 0 });
    const fired: number[] = [];
    setTimeout(() => {
      throw new Error('first timer broke');
    }, 10);
    setTimeout(() => fired.push(Date.now()), 20);
    expect(() => vi.advanceTimersByTime(30)).toThrow('first timer broke');
    expect(fired).toEqual([20]);
    expect(Date.now()).toBe(30);
  });
  it('passes: a 0 ms timer set while a timer runs is due 1 ms later', () => {
    vi.useFakeTimers({ now: 0 });
    const fired: number[] = [];
    setTimeout(() => {
      fired.push(Date.now());
      setTimeout(() => fired.push(Date.now()), 0);
    }, 5);
    vi.advanceTimersByTime(5);
    expect(fired).toEqual([5]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([5, 6]);
  });
  it('passes: an immediate runs before a timeout due at the same time', () => {
    vi.useFakeTimers({ now: 0 });
    const fired: string[] = [];
    setTimeout(() => fired.push('timeout'), 0);
    setImmediate(() => fired.push('immediate'));
    vi.advanceTimersByTime(0);
    expect(fired).toEqual(['immediate', 'timeout']);
  });
  it('passes: an interval of 0 runs once per millisecond (Vitest #3874)', () => {
    vi.useFakeTimers();
    let i = 0;
    const interval = setInterval(() => {
      i += 1;
      if (i === 3) clearInterval(interval);
    }, 0);
    vi.advanceTimersByTime(1);
    expect(i).toBe(1);
  });
});

describe('spies and stubs', () => {
  it('passes: mockImplementationOnce, then the implementation', () => {
    const f = vi.fn(() => 'impl').mockImplementationOnce(() => 'once');
    expect([f(), f()]).toEqual(['once', 'impl']);
  });
  it('passes: spyOn calls through and restores', () => {
    const o = { m: (x: number) => x * 2 };
    const original = o.m;
    const spy = vi.spyOn(o, 'm');
    expect(o.m(2)).toBe(4);
    expect(spy).toHaveBeenCalledWith(2);
    spy.mockRestore();
    expect(o.m).toBe(original);
  });
  it('passes: stubGlobal sets, and the next test sees it gone', () => {
    vi.stubGlobal('vcTestOracleGlobal', 1);
    expect((globalThis as Record<string, unknown>).vcTestOracleGlobal).toBe(1);
  });
  it('passes: unstubGlobals ran before this test', () => {
    expect('vcTestOracleGlobal' in globalThis).toBe(false);
  });
  it('passes: restoreAllMocks does not re-run a restore mockRestore already ran (Vitest #11811)', () => {
    const original = () => 'original';
    const obj = { fn: original };
    const spy = vi.spyOn(obj, 'fn');
    spy.mockRestore();
    const later = () => 'assigned after the restore';
    obj.fn = later;
    vi.restoreAllMocks();
    expect(obj.fn).toBe(later);
  });
});
