/**
 * `expect` under both runners: each FAILS test must fail, each passes test must pass.
 */
import { describe, expect, it, vi } from 'vitest';

describe('equality', () => {
  it('passes: toEqual ignores undefined properties', () => {
    expect({ a: 1, b: undefined }).toEqual({ a: 1 });
  });
  it('FAILS: toEqual on +0 and -0', () => {
    expect(0).toEqual(-0);
  });
  it('passes: toEqual on NaN', () => {
    expect(Number.NaN).toEqual(Number.NaN);
  });
  it('FAILS: toBe on two equal objects', () => {
    expect({ a: 1 }).toBe({ a: 1 });
  });
  it('passes: Map and Set by entries', () => {
    expect(new Map([[1, { a: 1 }]])).toEqual(new Map([[1, { a: 1 }]]));
    expect(new Set([1, 2])).toEqual(new Set([2, 1]));
  });
  it('FAILS: Set with a different member', () => {
    expect(new Set([1, 2])).toEqual(new Set([1, 3]));
  });
  it('passes: errors by name and message', () => {
    expect(new TypeError('x')).toEqual(new TypeError('x'));
  });
  it('FAILS: errors with different messages', () => {
    expect(new Error('x')).toEqual(new Error('y'));
  });
  it('passes: toMatchObject on a subset, nested and in arrays', () => {
    expect({ a: { b: 1, c: 2 }, d: [{ e: 1, f: 2 }] }).toMatchObject({ a: { b: 1 }, d: [{ e: 1 }] });
  });
  it('FAILS: toMatchObject with an array of another length', () => {
    expect({ d: [1, 2] }).toMatchObject({ d: [1] });
  });
});

describe('asymmetric matchers', () => {
  it('passes: any, anything, objectContaining, arrayContaining, stringContaining, stringMatching', () => {
    expect({ n: 1, s: 'hello', a: [1, 2, 3], o: { x: 1, y: 2 } }).toEqual({
      n: expect.any(Number),
      s: expect.stringContaining('ell'),
      a: expect.arrayContaining([3, 1]),
      o: expect.objectContaining({ y: 2 }),
    });
    expect('abc').toEqual(expect.stringMatching(/^a/));
    expect(0).toEqual(expect.anything());
  });
  it('FAILS: anything does not match undefined', () => {
    expect({ a: undefined }).toEqual({ a: expect.anything() });
  });
  it('FAILS: objectContaining with a key the object lacks', () => {
    expect({ a: 1 }).toEqual(expect.objectContaining({ b: 1 }));
  });
});

describe('throwing', () => {
  it('passes: toThrow by string, regex, class and instance', () => {
    const f = () => {
      throw new TypeError('bad input');
    };
    expect(f).toThrow('bad');
    expect(f).toThrow(/input$/);
    expect(f).toThrow(TypeError);
    expect(f).toThrow(new TypeError('bad input'));
  });
  it('FAILS: toThrow with an error instance of another class, same message', () => {
    expect(() => {
      throw new TypeError('bad input');
    }).toThrow(new Error('bad input'));
  });
  it('FAILS: toThrow when nothing throws', () => {
    expect(() => 1).toThrow();
  });
  it('FAILS: toThrow with the wrong class', () => {
    expect(() => {
      throw new Error('x');
    }).toThrow(TypeError);
  });
  it('passes: rejects.toThrow', async () => {
    await expect(Promise.reject(new Error('gone'))).rejects.toThrow('gone');
  });
  it('FAILS: rejects on a promise that resolves', async () => {
    await expect(Promise.resolve(1)).rejects.toThrow();
  });
});

describe('the rest', () => {
  it('passes: not inverts', () => {
    expect(1).not.toBe(2);
    expect([1, 2]).not.toContain(3);
  });
  it('FAILS: not on a match', () => {
    expect([1, 2]).not.toContain(2);
  });
  it('passes: numbers, length, property, type', () => {
    expect(0.1 + 0.2).toBeCloseTo(0.3);
    expect([1, 2]).toHaveLength(2);
    expect({ a: { b: [1, { c: 3 }] } }).toHaveProperty('a.b[1].c', 3);
    expect('x').toBeTypeOf('string');
    expect(2).toBeGreaterThan(1);
  });
  it('FAILS: toHaveProperty with the wrong value', () => {
    expect({ a: { b: 1 } }).toHaveProperty('a.b', 2);
  });
  it('FAILS: a message passed to expect does not change the verdict', () => {
    expect(1, 'the count').toBe(2);
  });
  it('FAILS: expect.unreachable', () => {
    expect.unreachable('never here');
  });
  it('passes: custom matcher through expect.extend', () => {
    expect.extend({
      toBeEven(received: number) {
        return { pass: received % 2 === 0, message: () => `expected ${received} ${this.isNot ? 'not ' : ''}to be even` };
      },
    });
    (expect(4) as unknown as { toBeEven(): void }).toBeEven();
    (expect(3).not as unknown as { toBeEven(): void }).toBeEven();
  });
  it('passes: mock matchers', () => {
    const f = vi.fn();
    f(1, { a: 2 });
    f('x');
    expect(f).toHaveBeenCalledTimes(2);
    expect(f).toHaveBeenCalledWith(1, { a: 2 });
    expect(f).toHaveBeenCalledWith(1, expect.objectContaining({ a: 2 }));
    expect(f.mock.calls).toEqual([[1, { a: 2 }], ['x']]);
  });
  it('FAILS: toHaveBeenCalledWith on other arguments', () => {
    const f = vi.fn();
    f(1);
    expect(f).toHaveBeenCalledWith(2);
  });
});
