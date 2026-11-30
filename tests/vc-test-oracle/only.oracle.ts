/**
 * `.only` in a file: the other tests in it are skipped.
 */
import { describe, expect, it } from 'vitest';

it('skipped: not marked only', () => {
  throw new Error('never runs');
});

// biome-ignore lint/suspicious/noFocusedTests: this file tests .only.
it.only('passes: marked only', () => {
  expect(1).toBe(1);
});

describe('a suite with an only inside', () => {
  it('skipped: its other test', () => {
    throw new Error('never runs');
  });
  // biome-ignore lint/suspicious/noFocusedTests: this file tests .only.
  it.only('passes: its only test', () => {
    expect(2).toBe(2);
  });
});

// biome-ignore lint/suspicious/noFocusedTests: this file tests .only.
describe.only('an only suite', () => {
  it('passes: every test in it runs', () => {
    expect(3).toBe(3);
  });
});
