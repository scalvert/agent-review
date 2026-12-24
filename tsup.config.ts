import { defineConfig } from 'tsup';

export default defineConfig([
  {
    // The library: one file per `exports` subpath, with type declarations.
    entry: {
      index: 'src/index.mjs',
      'adapters/git': 'src/adapters/git.mjs',
      'adapters/github': 'src/adapters/github.mjs',
      'adapters/npm': 'src/adapters/npm.mjs',
      'cli/run': 'src/cli/run.mjs',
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
    entry: { 'cli/main': 'src/cli/main.mjs' },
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
