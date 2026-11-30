/**
 * vc-test's module mocks: the hoisted `vi.mock`, the factory's `importOriginal`,
 * `doMock` after `resetModules`, `doUnmock` and `importActual`.
 * Why: ESM evaluates imports before the module body, so a mock that is not
 * hoisted above them is registered too late and the real module is read.
 * Shows: the static import is the mock, the factory saw the real one, a later
 * `doMock` reaches a fresh import, `doUnmock` brings the real module back, and
 * `importActual` never sees a mock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { add, value } from './vc-test-mocks-fixture';

const made = vi.hoisted(() => ({ factories: 0 }));
vi.mock('./vc-test-mocks-fixture', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./vc-test-mocks-fixture')>();
  made.factories++;
  return { ...actual, value: 'mocked', add: (a: number, b: number) => actual.add(a, b) * 10 };
});

afterEach(() => {
  vi.resetModules();
});

describe('a hoisted vi.mock', () => {
  it('answers the static import with the factory result', () => {
    expect(value).toBe('mocked');
    expect(add(2, 3)).toBe(50);
    expect(made.factories).toBe(1);
  });

  it('gives the factory the real module through importOriginal', async () => {
    const actual = await vi.importActual<typeof import('./vc-test-mocks-fixture')>('./vc-test-mocks-fixture');
    expect(actual.value).toBe('real');
    expect(actual.add(2, 3)).toBe(5);
  });

  it('leaves the mock to doMock and doUnmock, which resetModules makes visible', async () => {
    vi.doMock('./vc-test-mocks-fixture', () => ({ value: 'later', add: () => 0 }));
    vi.resetModules();
    const mocked = await import('./vc-test-mocks-fixture');
    expect(mocked.value).toBe('later');

    vi.doUnmock('./vc-test-mocks-fixture');
    vi.resetModules();
    const real = await import('./vc-test-mocks-fixture');
    expect(real.value).toBe('real');
  });
});
