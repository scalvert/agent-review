import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Most tests here spawn real processes: the built CLI, git, and in the
    // store test 40 Node writers at once. On a three-core macOS CI runner,
    // a test that overlaps those 40 writers is starved of CPU: a CLI test
    // that takes half a second locally took 7.5 seconds there. Vitest's
    // default of 5 seconds is too short for that; 30 seconds is not.
    testTimeout: 30_000,
  },
});
