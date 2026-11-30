/**
 * Hook order and hook failures under both runners.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const order: string[] = [];

beforeAll(() => {
  order.push('beforeAll');
});
beforeEach(() => {
  order.push('beforeEach outer');
});
afterEach(() => {
  order.push('afterEach outer');
});

describe('order', () => {
  beforeEach(() => {
    order.push('beforeEach inner');
    return () => order.push('cleanup inner');
  });
  afterEach(() => {
    order.push('afterEach inner 1');
  });
  // biome-ignore lint/suspicious/noDuplicateTestHooks: two hooks on one suite is the order under test.
  afterEach(() => {
    order.push('afterEach inner 2');
  });
  it('runs', () => {
    order.push('test');
  });
  it('passes: the hooks ran in Vitest order', () => {
    // A beforeEach's returned cleanup runs after every afterEach, the outer ones included.
    expect(order.slice(0, 9)).toEqual([
      'beforeAll',
      'beforeEach outer',
      'beforeEach inner',
      'test',
      'afterEach inner 2',
      'afterEach inner 1',
      'afterEach outer',
      'cleanup inner',
      'beforeEach outer',
    ]);
  });
});

describe('failures', () => {
  describe('in beforeEach', () => {
    beforeEach(() => {
      throw new Error('setup broke');
    });
    it('FAILS: the test after a throwing beforeEach', () => {});
  });
  describe('in afterEach', () => {
    afterEach(() => {
      throw new Error('teardown broke');
    });
    it('FAILS: the test before a throwing afterEach', () => {});
  });
  it.fails('passes: it.fails on a test that throws', () => {
    throw new Error('expected');
  });
  it.fails('FAILS: it.fails on a test that passes', () => {});
  it.skip('skipped: it.skip', () => {
    throw new Error('never runs');
  });
  it.skipIf(true)('skipped: it.skipIf(true)', () => {
    throw new Error('never runs');
  });
  it.todo('todo: it.todo');
  it('skipped: context.skip()', ({ skip }) => {
    skip();
    throw new Error('never runs');
  });
});

describe('a throwing beforeAll', () => {
  beforeAll(() => {
    throw new Error('beforeAll broke');
  });
  it('skipped: a test under a throwing beforeAll', () => {});
});
