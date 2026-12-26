import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  BUSY,
  CONFLICT,
  CORRUPT,
  INVALID,
  LEGACY_IMPORTED,
  OP_ID_REUSED,
  defaultStateRoot,
  digestOf,
  importLegacyV1,
  keyFile,
  legacyV1Path,
  openLog,
  reviewPaths,
  sha256,
} from '../src/index.ts';
import type {
  EventInput,
  LegacyImportedData,
  LogOptions,
  LoggedEvent,
  ReviewReference,
  StoreError,
} from '../src/index.ts';

const FIXTURE = new URL('fixtures/append.ts', import.meta.url).pathname;
// Node runs the TypeScript fixture by stripping its types. The flag is the
// default from Node 22.18 on; --no-warnings keeps stderr to the fixture's own
// output, which the tests parse.
const STRIP_TYPES = ['--experimental-strip-types', '--no-warnings'];
const REF = { repo: 'acme/widgets', key: 'feat/x' };
const root = (): string => mkdtempSync(path.join(tmpdir(), 'store-'));
const event = (n: number, actor = 'agent:test'): EventInput => ({
  type: 'test.wrote',
  actor,
  data: { n },
});

// The events these tests write, and the state the counting reducer keeps.
type Wrote = LoggedEvent<string, { n: number }>;
interface Counted {
  count: number;
  values: number[];
}

// A reducer that counts events and keeps their values in order.
const counting: LogOptions<Counted, Wrote> = {
  reducer: (s, logged) => ({ count: s.count + 1, values: [...s.values, logged.data.n] }),
  initial: { count: 0, values: [] },
  reducerVersion: 'count/1',
};

const code = (c: string) => (error: StoreError) => error.code === c;

test('paths: v2 lives under v2/, with the v1 key encoding', () => {
  const r = '/state';
  assert.equal(reviewPaths(r, REF).dir, '/state/v2/acme/widgets/feat%2Fx');
  assert.equal(legacyV1Path(r, REF), '/state/reviews/acme/widgets/feat%2Fx.json');
  assert.notEqual(keyFile('a/b'), keyFile('a_b'));
  assert.throws(() => reviewPaths(r, { repo: 'nope', key: '1' }), code(INVALID));
  assert.throws(() => reviewPaths(r, { repo: 'a/b', key: '' }), code(INVALID));
});

test('defaultStateRoot has no personal or tool-specific locations', () => {
  assert.equal(defaultStateRoot({ PTAL_STATE_DIR: '/p' }, '/home/u'), '/p');
  assert.equal(
    defaultStateRoot({ PTAL_STATE_DIR: '/p', AGENT_REVIEWS_STATE_DIR: '/x' }, '/home/u'),
    '/p'
  );
  assert.equal(defaultStateRoot({ AGENT_REVIEWS_STATE_DIR: '/x' }, '/home/u'), '/x');
  assert.equal(defaultStateRoot({ XDG_STATE_HOME: '/xdg' }, '/home/u'), '/xdg/ptal');
  assert.equal(defaultStateRoot({}, '/home/u'), '/home/u/.local/state/ptal');
});

test('append and read: sequence numbers run 1, 2, 3 and the snapshot matches the log', () => {
  const log = openLog(root(), REF, counting);
  assert.deepEqual(log.append([event(1)]).seqs, [1]);
  const r = log.append([event(2), event(3)], { opId: 'two' });
  assert.deepEqual(r.seqs, [2, 3]);
  assert.deepEqual(r.state, { count: 3, values: [1, 2, 3] });
  const read = log.read();
  assert.equal(read.seq, 3);
  const [first] = read.events;
  assert.ok(first);
  assert.match(first.op.id, /^auto:[0-9a-f]{24}$/);
  assert.deepEqual(
    read.events
      .slice(1)
      .map((logged) => [logged.seq, logged.op.id, logged.op.index, logged.op.size]),
    [
      [2, 'two', 0, 2],
      [3, 'two', 1, 2],
    ]
  );
  assert.equal(
    first.op.digest,
    digestOf([{ type: 'test.wrote', actor: 'agent:test', data: { n: 1 } }])
  );
  assert.deepEqual(read.state, { count: 3, values: [1, 2, 3] });
});

test('invalid events are rejected before anything is written', () => {
  const log = openLog(root(), REF);
  assert.throws(() => log.append([]), code(INVALID));
  assert.throws(() => log.append([{ type: 'Bad Type', actor: 'agent:x' }]), code(INVALID));
  assert.throws(() => log.append([{ type: 'ok', actor: 'robot' }]), code(INVALID));
  assert.throws(() => log.append([{ type: 'ok', actor: 'agent:x', data: [1] }]), code(INVALID));
  assert.throws(
    // The second event has no actor on purpose.
    () => log.append([event(1), { type: 'ok' } as unknown as EventInput]),
    code(INVALID),
    'one bad event rejects the whole batch'
  );
  assert.equal(log.read().seq, 0);
});

test('a retry with the same operation ID writes nothing and returns the first result', () => {
  const log = openLog(root(), REF, counting);
  const first = log.append([event(1)], { opId: 'op-1' });
  const again = log.append([event(1)], { opId: 'op-1' });
  assert.deepEqual(again.seqs, first.seqs);
  assert.equal(again.duplicate, true);
  assert.equal(log.read().seq, 1);
  // Without an explicit ID, every append is new: a value can change and
  // change back (A, B, A), and the store must not drop the second A.
  log.append([event(5)]);
  log.append([event(6)]);
  assert.equal(log.append([event(5)]).duplicate, false);
  assert.deepEqual(log.read().state?.values, [1, 5, 6, 5]);
});

test('reusing an operation ID for different events is an error', () => {
  const log = openLog(root(), REF);
  log.append([event(1)], { opId: 'op-1' });
  assert.throws(() => log.append([event(2)], { opId: 'op-1' }), code(OP_ID_REUSED));
  assert.equal(log.read().seq, 1);
});

test('expectSeq: an append fails if the log moved since the caller read it', () => {
  const log = openLog(root(), REF);
  log.append([event(1)]);
  const { seq } = log.read();
  log.append([event(2)]);
  assert.throws(
    () => log.append([event(3)], { expectSeq: seq }),
    (error: StoreError) => error.code === CONFLICT && error.details.seq === 2
  );
  assert.deepEqual(log.append([event(3)], { expectSeq: 2 }).seqs, [3]);
});

test('a partial last line from a crash is reported, then removed by the next append', () => {
  const log = openLog(root(), REF, counting);
  log.append([event(1)]);
  const partial = '{"schema":"agent-review.event/v1","seq":2,"ty';
  appendFileSync(log.paths.log, partial);
  const read = log.read();
  assert.equal(read.seq, 1);
  assert.deepEqual(read.recovered, [
    { kind: 'partial-last-line', bytes: Buffer.byteLength(partial) },
  ]);
  const r = log.append([event(2)]);
  assert.deepEqual(r.seqs, [2]);
  assert.equal(r.recovered[0]?.kind, 'partial-last-line');
  assert.deepEqual(log.read().recovered, []);
  assert.deepEqual(log.read().state?.values, [1, 2]);
});

test('a crash partway through a batch drops the whole batch, and the retry writes all of it', () => {
  const log = openLog(root(), REF, counting);
  log.append([event(1)]);
  log.append([event(2), event(3)], { opId: 'batch' });
  // Keep only the batch's first line, as if the write stopped there.
  const lines = readFileSync(log.paths.log, 'utf8').split('\n');
  writeFileSync(log.paths.log, `${lines[0]}\n${lines[1]}\n${lines[2]?.slice(0, 20)}`);
  const read = log.read();
  assert.equal(read.seq, 1, 'the partial batch does not count');
  assert.deepEqual(
    read.recovered.map((r) => r.kind),
    ['partial-last-line', 'partial-batch']
  );
  const retry = log.append([event(2), event(3)], { opId: 'batch' });
  assert.equal(retry.duplicate, false, 'the retry is written, not mistaken for the crashed batch');
  assert.deepEqual(retry.seqs, [2, 3]);
  assert.deepEqual(log.read().state?.values, [1, 2, 3]);
  assert.deepEqual(log.read().recovered, []);
});

test('a bad line in the middle is corruption: reading and writing fail, and nothing changes', () => {
  const log = openLog(root(), REF);
  log.append([event(1)]);
  log.append([event(2)]);
  const lines = readFileSync(log.paths.log, 'utf8').split('\n');
  lines[0] = '{not json';
  writeFileSync(log.paths.log, lines.join('\n'));
  const before = readFileSync(log.paths.log, 'utf8');
  assert.throws(
    () => log.read(),
    (error: StoreError) => error.code === CORRUPT && error.details.line === 1
  );
  assert.throws(() => log.append([event(3)]), code(CORRUPT));
  assert.equal(readFileSync(log.paths.log, 'utf8'), before);
});

test('a gap in sequence numbers is corruption', () => {
  const log = openLog(root(), REF);
  log.append([event(1)]);
  log.append([event(2)]);
  const lines = readFileSync(log.paths.log, 'utf8').trimEnd().split('\n');
  writeFileSync(log.paths.log, `${lines[1]}\n`);
  assert.throws(
    () => log.read(),
    (error: StoreError) => error.code === CORRUPT && /no gaps/.test(error.message)
  );
});

test('the snapshot is a cache: missing, stale or from another reducer version, it is rebuilt', () => {
  const r = root();
  const log = openLog(r, REF, counting);
  log.append([event(1)]);
  log.append([event(2)]);
  rmSync(log.paths.snapshot);
  assert.deepEqual(log.read().state, { count: 2, values: [1, 2] });
  writeFileSync(
    log.paths.snapshot,
    JSON.stringify({
      schema: 'agent-review.snapshot/v1',
      reducerVersion: 'count/1',
      seq: 2,
      state: { count: 99, values: [] },
    })
  );
  assert.equal(log.read().state?.count, 99, 'a current snapshot is used as is');
  const v2 = openLog(r, REF, { ...counting, reducerVersion: 'count/2' });
  assert.equal(v2.read().state?.count, 2, 'another reducer version rebuilds');
  writeFileSync(log.paths.snapshot, '{torn');
  assert.equal(log.read().state?.count, 2, 'an unreadable snapshot rebuilds');
});

/**
 * Appends one event from a separate process.
 * @param r The state root.
 * @param n The event's value.
 * @param timeoutMs How long the writer waits for the lock.
 * @returns The writer's exit status and output.
 */
function writer(
  r: string,
  n: number,
  timeoutMs?: number
): Promise<{ status: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      ...STRIP_TYPES,
      FIXTURE,
      r,
      REF.repo,
      REF.key,
      String(n),
      ...(timeoutMs ? [String(timeoutMs)] : []),
    ]);
    let out = '';
    let errorOutput = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (errorOutput += d.toString()));
    child.on('close', (status) => resolve({ status, out, err: errorOutput }));
  });
}

/**
 * Starts `count` writer processes, waits until every one has started, then
 * lets them all append at once. Starting a process takes far longer than an
 * append, so without the barrier the writers would mostly run one after
 * another and the lock would rarely be contended.
 * @param r The state root.
 * @param count How many writers.
 * @returns Each writer's exit status and output.
 */
async function racingWriters(
  r: string,
  count: number
): Promise<{ status: number | null; out: string; err: string }[]> {
  let ready = 0;
  let allReady: (() => void) | undefined;
  const started = new Promise<void>((resolve) => (allReady = resolve));
  const children = Array.from({ length: count }, (_, index) => {
    const child = spawn(
      process.execPath,
      [...STRIP_TYPES, FIXTURE, r, REF.repo, REF.key, String(index + 1)],
      {
        env: { ...process.env, AGENT_REVIEW_TEST_BARRIER: '1' },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      }
    );
    (child.stdio[3] as NodeJS.ReadableStream).once('data', () => {
      ready += 1;
      if (ready === count) allReady?.();
    });
    let out = '';
    let errorOutput = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (errorOutput += d.toString()));
    const done = new Promise<{ status: number | null; out: string; err: string }>((resolve) =>
      child.on('close', (status) => resolve({ status, out, err: errorOutput }))
    );
    return { child, done };
  });
  await started;
  for (const { child } of children) child.stdin.end('go');
  return Promise.all(children.map(({ done }) => done));
}

test('16 writer processes appending at once: every event lands, with unique sequence numbers', async () => {
  const r = root();
  const results = await racingWriters(r, 16);
  assert.deepEqual(
    results.filter((x) => x.status !== 0),
    []
  );
  const { events } = openLog<unknown, Wrote>(r, REF).read();
  assert.equal(events.length, 16);
  assert.deepEqual(
    events.map((logged) => logged.seq),
    Array.from({ length: 16 }, (_, index) => index + 1)
  );
  assert.deepEqual(new Set(events.map((logged) => logged.data.n)).size, 16);
});

test('a held lock: the writer fails with store/busy and writes nothing', async () => {
  const r = root();
  const { lock, dir } = reviewPaths(r, REF);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'test' }));
  const result = await writer(r, 1, 200);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.err).code, BUSY);
  assert.equal(openLog(r, REF).read().seq, 0);
  assert.ok(existsSync(lock), "the holder's lock is left alone");
});

test('a held lock: the writer waits, then commits once the lock is released', async () => {
  const r = root();
  const { lock, dir } = reviewPaths(r, REF);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'test' }));
  const pending = writer(r, 1);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(openLog(r, REF).read().seq, 0);
  rmSync(lock);
  const result = await pending;
  assert.equal(result.status, 0);
  assert.equal(openLog(r, REF).read().seq, 1);
  assert.ok(!existsSync(lock));
});

const deadPid = () =>
  Number(
    spawnSync('node', ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
      .stdout
  );

test('a lock whose process is gone is recovered, and so is an old lock with no readable PID', () => {
  const r = root();
  const { lock, dir } = reviewPaths(r, REF);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: deadPid(), token: 'crashed' }));
  const log = openLog(r, REF);
  log.append([event(1)]);
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  log.append([event(2)]);
  assert.equal(log.read().seq, 2);
  assert.ok(!existsSync(lock));
  assert.ok(!existsSync(`${lock}.break`), 'the breaker is released');
});

test('a lock held by a live process is never removed, however old: the writer reports busy', () => {
  const r = root();
  const { lock, dir } = reviewPaths(r, REF);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'old' }));
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const log = openLog(r, REF, { lock: { timeoutMs: 150 } });
  assert.throws(() => log.append([event(1)]), code(BUSY));
  assert.ok(existsSync(lock), "the live owner's lock is still there");
  assert.equal(log.read().seq, 0);
});

test("only the breaker's holder reclaims; a breaker left by a crash is cleared", () => {
  const r = root();
  const { lock, dir } = reviewPaths(r, REF);
  mkdirSync(dir, { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: deadPid(), token: 'crashed' }));
  // Another live waiter is reclaiming: this writer must not touch the lock.
  writeFileSync(`${lock}.break`, JSON.stringify({ pid: process.pid, token: 'breaker' }));
  const log = openLog(r, REF, { lock: { timeoutMs: 150 } });
  assert.throws(() => log.append([event(1)]), code(BUSY));
  assert.ok(existsSync(lock), "the stale lock waits for the breaker's holder");
  // The breaker's holder crashed too: its breaker is cleared, then the lock.
  writeFileSync(`${lock}.break`, JSON.stringify({ pid: deadPid(), token: 'breaker' }));
  log.append([event(1)]);
  assert.equal(log.read().seq, 1);
  assert.ok(!existsSync(`${lock}.break`));
});

test('a failed append leaves no lock and no temp files', () => {
  const log = openLog(
    root(),
    { repo: 'a/b', key: '1' },
    {
      ...counting,
      reducer: () => {
        throw new Error('reducer failed');
      },
    }
  );
  assert.throws(() => log.append([event(1)]), /reducer failed/);
  assert.ok(!existsSync(log.paths.lock));
  assert.deepEqual(
    readdirSync(log.paths.dir).filter((n) => n.endsWith('.tmp')),
    []
  );
});

/**
 * Writes a v1 ledger where the v1 tools kept it.
 * @param r The state root.
 * @param reference The review.
 * @param extra Fields that replace the ledger's own.
 * @returns The ledger's path.
 */
function v1Ledger(r: string, reference: ReviewReference, extra: object = {}): string {
  const ledgerPath = legacyV1Path(r, reference);
  mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const ledger = {
    schema: 'scalvert.review/v1',
    repo: reference.repo,
    key: reference.key,
    rounds: [
      {
        round: 1,
        base: 'a'.repeat(40),
        head: 'b'.repeat(40),
        lenses: ['correctness'],
        models: [],
        runs: [],
        startedAt: '2026-10-01T00:00:00.000Z',
      },
    ],
    findings: [
      {
        id: 'F1',
        title: 't',
        disposition: { as: 'fixed', note: null, at: '2026-10-02T00:00:00.000Z' },
      },
    ],
    ...extra,
  };
  writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  return ledgerPath;
}

test('v1 import copies the ledger, marks it legacy, and leaves the v1 file untouched', () => {
  const r = root();
  const ledgerPath = v1Ledger(r, REF);
  const before = readFileSync(ledgerPath);
  const log = openLog<unknown, LoggedEvent<string, LegacyImportedData>>(r, REF);
  const imported = importLegacyV1(log, REF, ledgerPath);
  assert.equal(imported.imported, true);
  assert.equal(imported.digest, sha256(before));
  assert.deepEqual(readFileSync(ledgerPath), before, 'the v1 file is byte-for-byte unchanged');
  const [logged] = log.read().events;
  assert.ok(logged);
  assert.equal(logged.type, LEGACY_IMPORTED);
  assert.equal(logged.actor, 'system:legacy-import');
  assert.equal(logged.data.provenance, 'legacy');
  assert.deepEqual(logged.data.source, {
    schema: 'scalvert.review/v1',
    path: ledgerPath,
    digest: sha256(before),
  });
  // The ledger is copied as it is, so its findings are untyped.
  const [copied] = (logged.data.ledger.findings ?? []) as { disposition: { as: string } }[];
  assert.equal(copied?.disposition.as, 'fixed', 'dispositions carry over as history');
});

test('v1 import is idempotent, and a changed v1 file is imported again', () => {
  const r = root();
  const ledgerPath = v1Ledger(r, REF);
  const log = openLog<unknown, LoggedEvent<string, LegacyImportedData>>(r, REF);
  importLegacyV1(log, REF, ledgerPath);
  assert.equal(importLegacyV1(log, REF, ledgerPath).duplicate, true);
  assert.equal(log.read().seq, 1);
  v1Ledger(r, REF, { findings: [] });
  assert.equal(importLegacyV1(log, REF, ledgerPath).imported, true);
  assert.equal(log.read().seq, 2);
  // Changed back to the first content: that is current again, so it is
  // imported again rather than taken for the first import.
  v1Ledger(r, REF);
  assert.equal(importLegacyV1(log, REF, ledgerPath).imported, true);
  assert.equal(log.read().events.at(-1)?.data.findings, 1);
});

test('v1 import refuses a file that is not a v1 ledger for this review', () => {
  const r = root();
  const log = openLog(r, REF);
  assert.deepEqual(importLegacyV1(log, REF, path.join(r, 'missing.json')).imported, false);
  const other = v1Ledger(r, { repo: 'acme/other', key: '1' });
  assert.throws(() => importLegacyV1(log, REF, other), code(INVALID));
  const bad = path.join(r, 'bad.json');
  writeFileSync(bad, JSON.stringify({ schema: 'something/v9', repo: REF.repo, key: REF.key }));
  assert.throws(() => importLegacyV1(log, REF, bad), code(INVALID));
  assert.equal(log.read().seq, 0);
});
