import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as api from '../src/index.ts';
import { STRIP_TYPES } from './helpers.ts';

// The parts of package.json these tests read.
interface PackageJson {
  name: string;
  version: string;
  bin: Record<string, string>;
  exports: Record<string, { types: string; import: string }>;
}

const packageJson = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
) as PackageJson;

test("the reported version is the package's version", () => {
  assert.equal(api.VERSION, packageJson.version);
});

// The exports point at the build in dist/. These tests run the sources, so
// each export maps back to the file tsup builds it from. `npm run
// test:package` checks the built and installed package itself.
/**
 * The source file an export's built file comes from.
 * @param built The export's path in dist/, such as ./dist/cli/run.js.
 * @returns The source path, such as ../src/cli/run.ts.
 */
function sourceOf(built: string): string {
  const match = /^\.\/dist\/(.+)\.js$/.exec(built);
  assert.ok(match, `${built} is not a .js file in dist/`);
  return `../src/${match[1]}.ts`;
}

test('every exported entry point loads', async () => {
  for (const [name, entry] of Object.entries(packageJson.exports)) {
    assert.equal(entry.types, entry.import.replace(/\.js$/, '.d.ts'), name);
    const exported = await import(new URL(sourceOf(entry.import), import.meta.url).href);
    assert.ok(Object.keys(exported).length > 0, name);
  }
  const cliEntry = packageJson.exports['./cli'];
  assert.ok(cliEntry, 'package.json exports ./cli');
  const cli = (await import(new URL(sourceOf(cliEntry.import), import.meta.url).href)) as Record<
    string,
    unknown
  >;
  assert.equal(typeof cli.main, 'function', 'consumers run the CLI in process');
});

test('both bins, ptal and the older agent-review, are built from the bin source', () => {
  assert.equal(packageJson.name, 'ptal');
  assert.equal('private' in packageJson, false, 'the package is published as ptal');
  assert.deepEqual(Object.keys(packageJson.bin), ['ptal', 'agent-review']);
  for (const name of ['ptal', 'agent-review']) {
    assert.equal(packageJson.bin[name], 'dist/cli/main.js', name);
    assert.equal(sourceOf(`./${packageJson.bin[name]}`), '../src/cli/main.ts', name);
  }
});

test('importing the CLI runs nothing, even from a script named like the bin', () => {
  // A consumer's bundle is its own entry point, so an "am I the main module"
  // check in the imported code would be true and run the harness. There is
  // none: main() runs only when called.
  const r = spawnSync(
    process.execPath,
    [
      ...STRIP_TYPES,
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(new URL('../src/cli/run.ts', import.meta.url).href)});`,
      'review',
      'next',
    ],
    { encoding: 'utf8' }
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
});
