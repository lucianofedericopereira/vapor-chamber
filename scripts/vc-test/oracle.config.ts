/**
 * The oracle project: tests/vc-test-oracle/, run by Vitest and by vc-test
 * through scripts/vc-test/compare.mjs. Half its tests fail on purpose, so the
 * files are named `*.oracle.ts` and the default project never includes them.
 * The cleanup options are the default project's, so both runners are judged
 * on the settings the suite runs with.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/vc-test-oracle/**/*.oracle.ts'],
    testTimeout: 0,
    hookTimeout: 0,
    clearMocks: false,
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
  },
});
