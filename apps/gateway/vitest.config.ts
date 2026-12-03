import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: ['./vitest.setup.ts'],
    // The integration ones start processes and share ports.
    fileParallelism: false,
    testTimeout: 40000,
    // Starting a gateway can take up to 15 s on a busy CI runner (each file waits for its
    // /health): the default 10 s hook timeout would cut it short.
    hookTimeout: 30000,
  },
});
