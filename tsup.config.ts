import { defineConfig } from 'tsup';

export default defineConfig([
  {
    // The library: one file per `exports` subpath, with type declarations.
    entry: {
      index: 'src/index.ts',
      'adapters/git': 'src/adapters/git.ts',
      'adapters/github': 'src/adapters/github.ts',
      'adapters/npm': 'src/adapters/npm.ts',
      'cli/run': 'src/cli/run.ts',
    },
    format: ['esm'],
    target: 'node22',
    platform: 'node',
    dts: true,
    sourcemap: true,
    // tsup builds both configs at once, so this one leaves the bin's files
    // for the other to overwrite rather than racing it to delete them.
    clean: ['**/*', '!cli/main.js', '!cli/main.js.map'],
    outExtension: () => ({ js: '.js' }),
  },
  {
    // The bin.
    entry: { 'cli/main': 'src/cli/main.ts' },
    format: ['esm'],
    target: 'node22',
    platform: 'node',
    dts: false,
    sourcemap: true,
    shims: true,
    banner: { js: '#!/usr/bin/env node' },
    outExtension: () => ({ js: '.js' }),
  },
]);
