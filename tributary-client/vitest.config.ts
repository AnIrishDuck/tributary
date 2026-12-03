// vitest.config.ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 30000,
    // One process per test file, two at a time: a file that opens many
    // PGlite instances can hold a few gigabytes, and CI runners have as
    // little as 7 GB.
    pool: 'forks',
    poolOptions: { forks: { minForks: 1, maxForks: 2 } },
    setupFiles: ['./test/setup.ts'],
  },
});
