/** A module for tests/vc-test-mocks.test.ts to mock, so the mock has an original to read. */
export const value = 'real';

export function add(a: number, b: number): number {
  return a + b;
}
