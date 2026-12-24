import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.{mjs,js,ts}'],
    environment: 'node',
  },
});
