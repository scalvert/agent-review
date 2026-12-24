// An append-only event log per review, plus a snapshot derived from it.
//
// Guarantees, for writers on one machine:
//
// - Every append runs under the review's lock. It either commits all of its
//   events or none, and returns their sequence numbers. It never silently
//   drops another writer's events.
// - Sequence numbers start at 1 and have no gaps.
// - An append may carry an operation ID. Repeating an append with the same
//   ID and the same events returns the first result and writes nothing, so
//   a retry after a timeout or crash is safe. Reusing an ID for different
//   events is an error. Without an ID, every append is new: identical events
//   can legitimately repeat (a decision changed and then changed back), so
//   the store never guesses that they are a retry.
// - expectSeq makes an append conditional: it fails with store/conflict if
//   anyone appended since the caller read the log.
// - A crash in the middle of an append can leave a partial last line, or
//   only some of a batch's lines. That append never returned, so the whole
//   batch is dropped: read() reports it and the next append removes it, and
//   a retry writes the whole batch again. A bad line anywhere else is
//   corruption, and reading fails rather than guessing.
// - The snapshot is a cache. If it is missing, stale or from another reducer
//   version, it is rebuilt from the log.
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { canonicalJson, digestOf } from '../digest.mjs';
import { writeFileAtomic } from './atomic.mjs';
import { withLock } from './lock.mjs';
import { reviewPaths } from './paths.mjs';
import { StoreError, CONFLICT, CORRUPT, INVALID, OP_ID_REUSED } from './errors.mjs';

export const EVENT_SCHEMA = 'agent-review.event/v1';
export const SNAPSHOT_SCHEMA = 'agent-review.snapshot/v1';

const TYPE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
const ACTOR = /^(human|agent|system):[^\s].*$/;

/**
 * Checks one event a caller wants to append.
 * @param {any} event The event: type, actor and optional data.
 * @param {number} index Its place in the batch, from 0.
 * @returns {{ type: string, actor: string, data: object }} Only the fields the log stores.
 */
function checkEvent(event, index) {
  const where = `event ${index + 1}`;
  if (!event || typeof event !== 'object')
    throw new StoreError(INVALID, `${where}: must be an object`);
  if (typeof event.type !== 'string' || !TYPE.test(event.type))
    throw new StoreError(
      INVALID,
      `${where}: type must look like "review.started", got ${JSON.stringify(event.type)}`
    );
  if (typeof event.actor !== 'string' || !ACTOR.test(event.actor))
    throw new StoreError(
      INVALID,
      `${where}: actor must be human:<name>, agent:<runtime> or system:<name>, got ${JSON.stringify(event.actor)}`
    );
  if (
    event.data !== undefined &&
    (event.data === null || typeof event.data !== 'object' || Array.isArray(event.data))
  )
    throw new StoreError(INVALID, `${where}: data must be an object`);
  return { type: event.type, actor: event.actor, data: event.data ?? {} };
}

/**
 * Checks an append's operation ID, when it has one.
 * @param {unknown} opId The caller's operation ID.
 */
function checkOpId(opId) {
  if (opId !== undefined && (typeof opId !== 'string' || opId.length === 0 || opId.length > 200))
    throw new StoreError(INVALID, 'opId must be a nonempty string of at most 200 characters');
}

/**
 * Reads every complete line. A final line with no newline is a partial write
 * from a crash; anything else that does not parse is corruption.
 * @param {string} path The log file.
 * @returns {{ events: any[], tornBytes: number, size: number, dropped: object[] }} The
 * committed events, how many bytes past them to cut, the size to cut to, and
 * what was dropped.
 */
function parseLog(path) {
  if (!existsSync(path)) return { events: [], tornBytes: 0, size: 0, dropped: [] };
  const bytes = readFileSync(path);
  const end = bytes.lastIndexOf(0x0a) + 1;
  const events = [];
  const offsets = [];
  const lines = [];
  for (let at = 0; at < end;) {
    const nl = bytes.indexOf(0x0a, at);
    offsets.push(at);
    lines.push(bytes.subarray(at, nl).toString('utf8'));
    at = nl + 1;
  }
  for (const [index, line] of lines.entries()) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new StoreError(
        CORRUPT,
        `${path}: line ${index + 1} is not JSON; the log is corrupt, and nothing was changed`,
        { path, line: index + 1 }
      );
    }
    if (event?.schema !== EVENT_SCHEMA)
      throw new StoreError(
        CORRUPT,
        `${path}: line ${index + 1} has schema ${JSON.stringify(event?.schema)}, expected ${EVENT_SCHEMA}`,
        { path, line: index + 1 }
      );
    if (event.seq !== index + 1)
      throw new StoreError(
        CORRUPT,
        `${path}: line ${index + 1} has seq ${event.seq}; sequence numbers must run 1, 2, 3 with no gaps`,
        { path, line: index + 1 }
      );
    events.push(event);
  }
  const dropped = [];
  const tornBytes = bytes.length - end;
  if (tornBytes) dropped.push({ kind: 'partial-last-line', bytes: tornBytes });
  // A batch is written in one write. If its last events are missing, the
  // append crashed before it returned, so none of the batch counts.
  let size = end;
  const last = events.at(-1);
  if (last && last.op.index + 1 < last.op.size) {
    const first = events.findIndex(
      (event) => event.op.id === last.op.id && event.op.digest === last.op.digest
    );
    dropped.push({
      kind: 'partial-batch',
      opId: last.op.id,
      events: events.length - first,
      of: last.op.size,
    });
    // first is a real index: the last event belongs to its own batch.
    size = /** @type {number} */ (offsets[first]);
    events.splice(first);
  }
  return { events, tornBytes: bytes.length - size, size, dropped };
}

/**
 * Folds events into a state, one at a time.
 * @param {any[]} events The events, in order.
 * @param {(state: any, event: any) => any} reducer Returns the state after one event.
 * @param {any} state The state before the first event; not changed.
 * @returns {any} The state after the last event.
 */
function reduceEvents(events, reducer, state) {
  let out = state;
  for (const event of events) out = reducer(out, event);
  return out;
}

/**
 * Folds every event into the reducer's initial state.
 * @param {any[]} events The whole log.
 * @param {(state: any, event: any) => any} reducer Returns the state after one event.
 * @param {any} initial The state before any event; copied, not changed.
 * @returns {any} The state after the log.
 */
function reduceAll(events, reducer, initial) {
  return reduceEvents(events, reducer, structuredClone(initial));
}

/**
 * Reads the snapshot, if it matches the log and the reducer.
 * @param {string} path The snapshot file.
 * @param {number} seq The log's sequence number the snapshot must be at.
 * @param {string} reducerVersion The reducer version that must have made it.
 * @returns {any} The cached state, or undefined when there is no usable snapshot.
 */
function readSnapshot(path, seq, reducerVersion) {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    if (s.schema === SNAPSHOT_SCHEMA && s.seq === seq && s.reducerVersion === reducerVersion)
      return s.state;
  } catch {
    // A missing or unreadable snapshot is only a cache miss: the state is
    // rebuilt from the log.
  }
  return;
}

/**
 * Opens a review's event log.
 * @param {string} root The state root.
 * @param {{ repo?: unknown, key?: unknown }} reference The review: its repository and key.
 * @param {{ reducer?: ((state: any, event: any) => any) | null | undefined, initial?: any, reducerVersion?: string | undefined, lock?: any }} [options] The
 * reducer that turns events into state, its initial state and version, and lock options.
 * @returns {{ paths: any, read: () => any, append: (batch: any[], options?: { opId?: string | undefined, expectSeq?: number | undefined }) => any }} The
 * review's paths, and functions to read and append.
 */
export function openLog(
  root,
  reference,
  { reducer = null, initial = {}, reducerVersion = 'none', lock: lockOptions } = {}
) {
  const paths = reviewPaths(root, reference);

  /**
   * The state after the given events, from the snapshot when it is current.
   * @param {any[]} events The whole log.
   * @returns {any} The state, or undefined when the log has no reducer.
   */
  function stateFor(events) {
    if (!reducer) return;
    const seq = events.length;
    const cached = readSnapshot(paths.snapshot, seq, reducerVersion);
    return cached === undefined ? reduceAll(events, reducer, initial) : cached;
  }

  /**
   * Reads the log, without changing it.
   * @returns {{ events: any[], seq: number, state: any, recovered: object[] }} The
   * committed events, the last sequence number, the state and anything a crash left behind.
   */
  function read() {
    const { events, dropped } = parseLog(paths.log);
    return { events, seq: events.length, state: stateFor(events), recovered: dropped };
  }

  /**
   * Appends a batch of events under the review's lock, all or none.
   * @param {any[]} batch The events to append.
   * @param {{ opId?: string | undefined, expectSeq?: number | undefined }} [options] An
   * operation ID that makes a retry safe, and the sequence number the log must still be at.
   * @returns {any} The new events' sequence numbers, whether this was a repeat,
   * the log's sequence number and state, and anything a crash left behind.
   */
  function append(batch, { opId, expectSeq } = {}) {
    if (!Array.isArray(batch) || batch.length === 0)
      throw new StoreError(INVALID, 'append needs at least one event');
    const clean = batch.map((event, index) => checkEvent(event, index));
    const digest = digestOf(clean);
    checkOpId(opId);
    // Without an explicit ID, the append gets a unique one and is never
    // treated as a retry.
    const id = opId ?? `auto:${randomBytes(12).toString('hex')}`;

    mkdirSync(paths.dir, { recursive: true });
    return withLock(
      paths.lock,
      () => {
        const { events, tornBytes, size, dropped } = parseLog(paths.log);
        const recovered = dropped;
        if (tornBytes) {
          const fd = openSync(paths.log, 'r+');
          try {
            ftruncateSync(fd, size);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        }

        const earlier = events.filter((event) => event.op.id === id);
        if (earlier.length > 0) {
          if (earlier[0].op.digest !== digest) {
            throw new StoreError(
              OP_ID_REUSED,
              `operation ${id} was already used for different events; use a new operation ID`,
              { opId: id }
            );
          }
          return {
            seqs: earlier.map((event) => event.seq),
            duplicate: true,
            seq: events.length,
            state: stateFor(events),
            recovered,
          };
        }
        if (expectSeq !== undefined && expectSeq !== events.length) {
          throw new StoreError(
            CONFLICT,
            `the log moved: expected seq ${expectSeq}, found ${events.length}. Read it again and retry.`,
            { expectSeq, seq: events.length }
          );
        }

        const at = new Date().toISOString();
        const added = clean.map((event, index) => ({
          schema: EVENT_SCHEMA,
          seq: events.length + index + 1,
          at,
          op: { id, digest, index, size: clean.length },
          ...event,
        }));
        const fd = openSync(paths.log, 'a');
        try {
          writeSync(fd, added.map((event) => `${canonicalJson(event)}\n`).join(''));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }

        const all = [...events, ...added];
        let state;
        if (reducer) {
          const before = readSnapshot(paths.snapshot, events.length, reducerVersion);
          state =
            before === undefined
              ? reduceAll(all, reducer, initial)
              : reduceEvents(added, reducer, before);
          writeFileAtomic(
            paths.snapshot,
            `${JSON.stringify({ schema: SNAPSHOT_SCHEMA, reducerVersion, seq: all.length, state }, null, 2)}\n`
          );
        }
        return {
          seqs: added.map((event) => event.seq),
          duplicate: false,
          seq: all.length,
          state,
          recovered,
        };
      },
      lockOptions
    );
  }

  return { paths, read, append };
}
