import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // Test files exercise process-wide stdin/stdout, env vars, and workspace files.
    fileParallelism: false,
  },
});
