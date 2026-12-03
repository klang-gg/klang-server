import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: ['./vitest.setup.ts'],
    // The integration tests share a real database: in parallel they would step on each
    // other.
    fileParallelism: false,
  },
});
