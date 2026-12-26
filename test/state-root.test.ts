// The command line's state root: ptal's own directory, the older variable
// names with a warning, and the one-time copy of an older directory. Every
// test uses a temporary home directory.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  chooseStateRoot,
  cliStateRoot,
  copyLegacyState,
  MIGRATION_MARKER,
} from '../src/cli/state-root.ts';
import { defaultStateRoot } from '../src/index.ts';

const home = () => mkdtempSync(path.join(tmpdir(), 'home-'));

/**
 * Collects warnings.
 * @returns The warnings so far, and the function that adds one.
 */
function warnings() {
  const seen: string[] = [];
  return {
    seen,
    warn: (message: string) => {
      seen.push(message);
    },
  };
}

/**
 * Every file under a directory, with its bytes and modification time.
 * @param root The directory.
 * @returns Each file's path relative to root, its contents and its mtime.
 */
function snapshot(root: string): Record<string, { bytes: string; mtimeMs: number }> {
  const out: Record<string, { bytes: string; mtimeMs: number }> = {};
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(root, file)] = {
      bytes: readFileSync(file, 'base64'),
      mtimeMs: statSync(file).mtimeMs,
    };
  }
  return out;
}

/**
 * An older agent-reviews directory with one v2 review and one v1 ledger, each
 * dated in the past so a changed time would show.
 * @param h The home directory.
 * @returns The directory.
 */
function oldState(h: string): string {
  const old = path.join(h, '.local/state/agent-reviews');
  const review = path.join(old, 'v2/acme/widgets/7');
  mkdirSync(review, { recursive: true });
  writeFileSync(path.join(review, 'events.jsonl'), '{"seq":1}\n');
  mkdirSync(path.join(old, 'reviews/acme/widgets'), { recursive: true });
  writeFileSync(path.join(old, 'reviews/acme/widgets/7.json'), '{"v":1}\n');
  const past = new Date('2025-01-02T03:04:05Z');
  for (const file of ['v2/acme/widgets/7/events.jsonl', 'reviews/acme/widgets/7.json'])
    utimesSync(path.join(old, file), past, past);
  return old;
}

test('PTAL_STATE_DIR wins, with no warning and no copy', () => {
  const h = home();
  oldState(h);
  const w = warnings();
  assert.equal(
    cliStateRoot({ PTAL_STATE_DIR: '/p', AGENT_REVIEWS_STATE_DIR: '/a' }, h, w.warn),
    '/p'
  );
  assert.deepEqual(w.seen, []);
  assert.equal(
    existsSync(path.join(h, '.local/state/ptal')),
    false,
    'an explicit root is not copied into'
  );
});

test('the older variables are still read, each with one warning that names PTAL_STATE_DIR', () => {
  const h = home();
  const a = warnings();
  assert.equal(
    cliStateRoot({ AGENT_REVIEWS_STATE_DIR: '/a', SCALVERT_STATE_DIR: '/b' }, h, a.warn),
    '/a'
  );
  assert.equal(a.seen.length, 1);
  assert.match(String(a.seen[0]), /AGENT_REVIEWS_STATE_DIR.*PTAL_STATE_DIR/);
  const b = warnings();
  assert.equal(cliStateRoot({ SCALVERT_STATE_DIR: '/b' }, h, b.warn), '/b');
  assert.equal(b.seen.length, 1);
  assert.match(String(b.seen[0]), /SCALVERT_STATE_DIR.*PTAL_STATE_DIR/);
});

test('with nothing anywhere, the XDG or default ptal directory, and nothing is created', () => {
  const h = home();
  const w = warnings();
  assert.equal(cliStateRoot({}, h, w.warn), path.join(h, '.local/state/ptal'));
  assert.equal(cliStateRoot({ XDG_STATE_HOME: '/xdg' }, h), '/xdg/ptal');
  assert.deepEqual(w.seen, []);
  assert.equal(existsSync(path.join(h, '.local/state/ptal')), false);
});

test('first run after the rename: the old directory is copied once, and left as it was', () => {
  const h = home();
  const old = oldState(h);
  const before = snapshot(old);
  const w = warnings();
  const root = cliStateRoot({}, h, w.warn);
  const ptal = path.join(h, '.local/state/ptal');
  assert.equal(root, ptal);

  assert.deepEqual(snapshot(old), before, 'every old file has the same bytes and mtime');
  const copied = snapshot(ptal);
  for (const [file, { bytes }] of Object.entries(before)) assert.equal(copied[file]?.bytes, bytes);
  const marker = JSON.parse(readFileSync(path.join(ptal, MIGRATION_MARKER), 'utf8'));
  assert.equal(marker.from, old);
  assert.equal(marker.schema, 'ptal.migration/v1');
  assert.ok(Date.parse(marker.copiedAt) > 0);
  assert.equal(w.seen.length, 1);
  assert.match(String(w.seen[0]), /copied the reviews in .*agent-reviews/);
  assert.deepEqual(
    readdirSync(path.dirname(ptal)).filter((name) => name.includes('.copy-')),
    [],
    'no temporary sibling is left'
  );

  // A second run copies nothing, even though the old directory has changed.
  writeFileSync(path.join(old, 'v2/acme/widgets/7/events.jsonl'), '{"seq":1}\n{"seq":2}\n');
  mkdirSync(path.join(old, 'v2/acme/widgets/8'));
  writeFileSync(path.join(old, 'v2/acme/widgets/8/events.jsonl'), '{"seq":1}\n');
  const markerBefore = readFileSync(path.join(ptal, MIGRATION_MARKER), 'utf8');
  const again = warnings();
  assert.equal(cliStateRoot({}, h, again.warn), ptal);
  assert.deepEqual(again.seen, []);
  assert.equal(existsSync(path.join(ptal, 'v2/acme/widgets/8')), false);
  assert.equal(
    readFileSync(path.join(ptal, 'v2/acme/widgets/7/events.jsonl'), 'utf8'),
    '{"seq":1}\n'
  );
  assert.equal(readFileSync(path.join(ptal, MIGRATION_MARKER), 'utf8'), markerBefore);
});

test('the marker alone stops the copy, even with no reviews in the new directory', () => {
  const h = home();
  oldState(h);
  const ptal = path.join(h, '.local/state/ptal');
  mkdirSync(ptal, { recursive: true });
  writeFileSync(path.join(ptal, MIGRATION_MARKER), '{}\n');
  assert.equal(chooseStateRoot({}, h).copyFrom, null);
});

test('a new directory that already holds reviews is never copied into', () => {
  const h = home();
  oldState(h);
  mkdirSync(path.join(h, '.local/state/ptal/v2'), { recursive: true });
  assert.equal(chooseStateRoot({}, h).copyFrom, null);
});

test('an empty new directory is replaced by the copy', () => {
  const h = home();
  oldState(h);
  mkdirSync(path.join(h, '.local/state/ptal'), { recursive: true });
  cliStateRoot({}, h);
  assert.ok(existsSync(path.join(h, '.local/state/ptal/v2/acme/widgets/7/events.jsonl')));
});

test('a new directory with other files in it is refused with a reason, and nothing is copied', () => {
  const h = home();
  oldState(h);
  const ptal = path.join(h, '.local/state/ptal');
  mkdirSync(ptal, { recursive: true });
  writeFileSync(path.join(ptal, 'stray.txt'), 'x');
  assert.throws(() => cliStateRoot({}, h), /already holds other files.*PTAL_STATE_DIR/);
  assert.deepEqual(readdirSync(ptal), ['stray.txt']);
});

test('v1 ledgers from before the earlier rename are copied when there is no agent-reviews directory', () => {
  const h = home();
  mkdirSync(path.join(h, '.local/state/scalvert/reviews'), { recursive: true });
  assert.equal(chooseStateRoot({}, h).copyFrom, path.join(h, '.local/state/scalvert'));
  oldState(h);
  assert.equal(
    chooseStateRoot({}, h).copyFrom,
    path.join(h, '.local/state/agent-reviews'),
    'the agent-reviews directory comes first'
  );
});

test('a copy that fails partway leaves no new directory, no marker and no temporary sibling', () => {
  const h = home();
  const old = oldState(h);
  const before = snapshot(old);
  const ptal = path.join(h, '.local/state/ptal');
  assert.throws(
    () =>
      copyLegacyState(old, ptal, {
        copy: (_source, destination) => {
          // Part of the copy lands, then the disk fills up.
          mkdirSync(path.join(destination, 'v2'));
          writeFileSync(path.join(destination, 'v2/partial'), 'x');
          throw new Error('ENOSPC: no space left on device');
        },
      }),
    /could not copy the reviews in .*ENOSPC.*the next run tries again/
  );
  assert.equal(existsSync(ptal), false);
  assert.deepEqual(readdirSync(path.dirname(ptal)), ['agent-reviews']);
  assert.deepEqual(snapshot(old), before);

  // The next run tries again, and succeeds.
  cliStateRoot({}, h);
  assert.ok(existsSync(path.join(ptal, MIGRATION_MARKER)));
});

test('the library default reads PTAL_STATE_DIR, then the older name, and never copies', () => {
  const h = home();
  oldState(h);
  assert.equal(defaultStateRoot({ PTAL_STATE_DIR: '/p', AGENT_REVIEWS_STATE_DIR: '/a' }, h), '/p');
  assert.equal(defaultStateRoot({ AGENT_REVIEWS_STATE_DIR: '/a' }, h), '/a');
  assert.equal(
    defaultStateRoot({ SCALVERT_STATE_DIR: '/b' }, h),
    path.join(h, '.local/state/ptal')
  );
  assert.equal(existsSync(path.join(h, '.local/state/ptal')), false);
});
