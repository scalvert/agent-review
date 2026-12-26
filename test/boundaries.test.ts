// The core must not depend on adapters, on third-party packages, or on
// anything that runs other programs.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const CORE = new URL('../src/core/', import.meta.url).pathname;

/**
 * Every .ts file under a directory.
 * @param directory The directory to walk.
 * @returns The files' paths.
 */
function files(directory: string): string[] {
  return readdirSync(directory).flatMap((n) => {
    const p = path.join(directory, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('core imports only node: built-ins and other core modules', () => {
  const bad: string[] = [];
  for (const file of files(CORE)) {
    // Comments can mention imports; only code counts.
    const text = readFileSync(file, 'utf8')
      .replaceAll(/\/\*[\s\S]*?\*\//g, '')
      .replaceAll(/(^|[^:"'`])\/\/.*$/gm, '$1');
    // The pattern's one group always matches, so spec is never the default.
    for (const [, spec = ''] of text.matchAll(
      /(?:^|\n)\s*(?:import|export)[^"'`]*?from\s+["']([^"']+)["']/g
    )) {
      const builtin = spec.startsWith('node:') && spec !== 'node:child_process';
      const local =
        spec.startsWith('.') &&
        !path.join(file, '..', spec).includes(`${path.join(CORE, '..')}adapters`) &&
        path.join(file, '..', spec).startsWith(CORE);
      if (!builtin && !local) bad.push(`${path.relative(CORE, file)} imports ${spec}`);
    }
    if (/\bimport\s*\(/.test(text)) bad.push(`${path.relative(CORE, file)} uses a dynamic import`);
  }
  assert.deepEqual(bad, []);
});
