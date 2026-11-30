/**
 * Test names from `.each` and `.for` rows: both runners must name them the
 * same, or the comparison sees two different tests.
 */
import { describe, expect, it } from 'vitest';

it.each([
  [1, 'one'],
  [2, 'two'],
])('printf %d is %s', (n, word) => {
  expect(typeof n).toBe('number');
  expect(typeof word).toBe('string');
});

it.each([{ name: 'alpha', size: 1 }, { name: 'beta', size: 2 }])('object row $name of size $size', ({ size }) => {
  expect(size).toBeGreaterThan(0);
});

it.each(['a', 'b'])('single value %s at %#', (v) => {
  expect(v).toHaveLength(1);
});

it.for([
  [1, 2],
  [3, 4],
])('for row %d and %d', ([a, b]) => {
  expect(b - a).toBe(1);
});

describe.each([['x'], ['y']])('suite %s', (letter) => {
  it('has a letter', () => {
    expect(letter).toMatch(/^[xy]$/);
  });
  it('FAILS: in every row', () => {
    expect(letter).toBe('z');
  });
});
