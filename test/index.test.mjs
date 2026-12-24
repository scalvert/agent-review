import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as api from '../src/index.mjs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test("the reported version is the package's version", () => {
  assert.equal(api.VERSION, packageJson.version);
});

// The exports point at the build in dist/. These tests run the sources, so
// each export maps back to the file tsup builds it from. `npm run
// test:package` checks the built and installed package itself.
/**
 * The source file an export's built file comes from.
 * @param {string} built The export's path in dist/, such as ./dist/cli/run.js.
 * @returns {string} The source path, such as ../src/cli/run.mjs.
 */
function sourceOf(built) {
  const match = /^\.\/dist\/(.+)\.js$/.exec(built);
  assert.ok(match, `${built} is not a .js file in dist/`);
  return `../src/${match[1]}.mjs`;
}

test('every exported entry point loads', async () => {
  for (const [name, entry] of Object.entries(packageJson.exports)) {
    assert.equal(entry.types, entry.import.replace(/\.js$/, '.d.ts'), name);
    const exported = await import(new URL(sourceOf(entry.import), import.meta.url).href);
    assert.ok(Object.keys(exported).length > 0, name);
  }
  const cli = await import(
    new URL(sourceOf(packageJson.exports['./cli'].import), import.meta.url).href
  );
  assert.equal(typeof cli.main, 'function', 'consumers run the CLI in process');
});

test('the bin is built from the bin source', () => {
  assert.equal(packageJson.bin['agent-review'], 'dist/cli/main.js');
  assert.equal(sourceOf(`./${packageJson.bin['agent-review']}`), '../src/cli/main.mjs');
});

test('importing the CLI runs nothing, even from a script named like the bin', () => {
  // A consumer's bundle is its own entry point, so an "am I the main module"
  // check in the imported code would be true and run the harness. There is
  // none: main() runs only when called.
  const r = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(new URL('../src/cli/run.mjs', import.meta.url).href)});`,
      'review',
      'next',
    ],
    { encoding: 'utf8' }
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
});
