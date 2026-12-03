import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: ['./vitest.setup.ts'],
    // The integration ones start a bot gateway and share the API and its database.
    fileParallelism: false,
    testTimeout: 40000,
  },
});
