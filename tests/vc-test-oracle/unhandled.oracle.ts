/**
 * A rejection nothing handles. Vitest exits non-zero and keeps the test green,
 * and its JSON report does not name the error (Vitest #8669). vc-test reports
 * it as a failed entry of this file: a listed divergence.
 */
import { expect, it } from 'vitest';

it('passes: the test itself, with a rejection left behind', async () => {
  void Promise.reject(new Error('nobody handles this'));
  await new Promise((r) => setTimeout(r, 10));
  expect(1).toBe(1);
});
