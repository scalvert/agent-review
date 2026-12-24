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
import { canonicalJson, digestOf } from '../digest.ts';
import { writeFileAtomic } from './atomic.ts';
import { withLock, type LockOptions } from './lock.ts';
import { reviewPaths, type ReviewPaths, type ReviewReference } from './paths.ts';
import { StoreError, CONFLICT, CORRUPT, INVALID, OP_ID_REUSED } from './errors.ts';

export const EVENT_SCHEMA = 'agent-review.event/v1';
export const SNAPSHOT_SCHEMA = 'agent-review.snapshot/v1';

const TYPE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
const ACTOR = /^(human|agent|system):[^\s].*$/;

/**
 * An event a caller appends: its type, who wrote it, and its data.
 */
export interface EventInput {
  type: string;
  actor: string;
  data?: object | undefined;
}

/**
 * The append an event belongs to: its ID, its events' digest, and the event's place in it.
 */
export interface EventOp {
  id: string;
  digest: string;
  index: number;
  size: number;
}

/**
 * An event as the log stores it.
 */
export interface LoggedEvent<Type extends string = string, Data extends object = object> {
  schema: typeof EVENT_SCHEMA;
  seq: number;
  at: string;
  op: EventOp;
  type: Type;
  actor: string;
  data: Data;
}

/**
 * What a crash left behind, which a read reports and the next append removes.
 */
export type Dropped =
  | { kind: 'partial-last-line'; bytes: number }
  | { kind: 'partial-batch'; opId: string; events: number; of: number };

/**
 * Returns the state after one event; it may change and return the state it is given.
 */
export type Reducer<S, E extends LoggedEvent = LoggedEvent> = (state: S, event: E) => S;

/**
 * How a log turns events into state, and how it locks.
 */
export interface LogOptions<S, E extends LoggedEvent = LoggedEvent> {
  reducer?: Reducer<S, E> | null | undefined;
  initial?: S | undefined;
  reducerVersion?: string | undefined;
  lock?: LockOptions | undefined;
}

/**
 * An operation ID that makes a retry safe, and the sequence number the log must still be at.
 */
export interface AppendOptions {
  opId?: string | undefined;
  expectSeq?: number | undefined;
}

/**
 * The log as read: the committed events, the last sequence number, the state
 * (undefined when the log has no reducer) and anything a crash left behind.
 */
export interface LogRead<S, E extends LoggedEvent = LoggedEvent> {
  events: E[];
  seq: number;
  state: S | undefined;
  recovered: Dropped[];
}

/**
 * What an append did: the new events' sequence numbers, whether this was a
 * repeat, the log's sequence number and state, and anything a crash left behind.
 */
export interface AppendResult<S> {
  seqs: number[];
  duplicate: boolean;
  seq: number;
  state: S | undefined;
  recovered: Dropped[];
}

/**
 * A review's event log.
 */
export interface EventLog<S, E extends LoggedEvent = LoggedEvent> {
  paths: ReviewPaths;
  read: () => LogRead<S, E>;
  append: (batch: readonly EventInput[], options?: AppendOptions) => AppendResult<S>;
}

/**
 * Checks one event a caller wants to append.
 * @param event The event: type, actor and optional data.
 * @param index Its place in the batch, from 0.
 * @returns Only the fields the log stores.
 */
function checkEvent(event: unknown, index: number): { type: string; actor: string; data: object } {
  const where = `event ${index + 1}`;
  if (!event || typeof event !== 'object')
    throw new StoreError(INVALID, `${where}: must be an object`);
  // Any fields at all: each is checked below.
  const fields = event as { type?: unknown; actor?: unknown; data?: unknown };
  if (typeof fields.type !== 'string' || !TYPE.test(fields.type))
    throw new StoreError(
      INVALID,
      `${where}: type must look like "review.started", got ${JSON.stringify(fields.type)}`
    );
  if (typeof fields.actor !== 'string' || !ACTOR.test(fields.actor))
    throw new StoreError(
      INVALID,
      `${where}: actor must be human:<name>, agent:<runtime> or system:<name>, got ${JSON.stringify(fields.actor)}`
    );
  if (
    fields.data !== undefined &&
    (fields.data === null || typeof fields.data !== 'object' || Array.isArray(fields.data))
  )
    throw new StoreError(INVALID, `${where}: data must be an object`);
  return { type: fields.type, actor: fields.actor, data: fields.data ?? {} };
}

/**
 * Checks an append's operation ID, when it has one.
 * @param opId The caller's operation ID.
 */
function checkOpId(opId: unknown): asserts opId is string | undefined {
  if (opId !== undefined && (typeof opId !== 'string' || opId.length === 0 || opId.length > 200))
    throw new StoreError(INVALID, 'opId must be a nonempty string of at most 200 characters');
}

/**
 * The log file as read, before any repair.
 */
interface ParsedLog {
  events: LoggedEvent[];
  tornBytes: number;
  size: number;
  dropped: Dropped[];
}

/**
 * Reads every complete line. A final line with no newline is a partial write
 * from a crash; anything else that does not parse is corruption.
 * @param path The log file.
 * @returns The
 * committed events, how many bytes past them to cut, the size to cut to, and
 * what was dropped.
 */
function parseLog(path: string): ParsedLog {
  if (!existsSync(path)) return { events: [], tornBytes: 0, size: 0, dropped: [] };
  const bytes = readFileSync(path);
  const end = bytes.lastIndexOf(0x0a) + 1;
  const events: LoggedEvent[] = [];
  const offsets: number[] = [];
  const lines: string[] = [];
  for (let at = 0; at < end;) {
    const nl = bytes.indexOf(0x0a, at);
    offsets.push(at);
    lines.push(bytes.subarray(at, nl).toString('utf8'));
    at = nl + 1;
  }
  for (const [index, line] of lines.entries()) {
    // A stored line, checked for its schema and sequence number below. The
    // harness wrote every field, so the rest of the event is trusted.
    let event: LoggedEvent | null;
    try {
      event = JSON.parse(line) as LoggedEvent | null;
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
  const dropped: Dropped[] = [];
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
    size = offsets[first] as number;
    events.splice(first);
  }
  return { events, tornBytes: bytes.length - size, size, dropped };
}

/**
 * Folds events into a state, one at a time.
 * @param events The events, in order.
 * @param reducer Returns the state after one event.
 * @param state The state before the first event; not changed.
 * @returns The state after the last event.
 */
function reduceEvents<S, E extends LoggedEvent>(
  events: readonly E[],
  reducer: Reducer<S, E>,
  state: S
): S {
  let out = state;
  for (const event of events) out = reducer(out, event);
  return out;
}

/**
 * Folds every event into the reducer's initial state.
 * @param events The whole log.
 * @param reducer Returns the state after one event.
 * @param initial The state before any event; copied, not changed.
 * @returns The state after the log.
 */
function reduceAll<S, E extends LoggedEvent>(
  events: readonly E[],
  reducer: Reducer<S, E>,
  initial: S
): S {
  return reduceEvents(events, reducer, structuredClone(initial));
}

/**
 * Reads the snapshot, if it matches the log and the reducer.
 * @param path The snapshot file.
 * @param seq The log's sequence number the snapshot must be at.
 * @param reducerVersion The reducer version that must have made it.
 * @returns The cached state, or undefined when there is no usable snapshot.
 */
function readSnapshot<S>(path: string, seq: number, reducerVersion: string): S | undefined {
  try {
    // The harness wrote the snapshot; its schema, seq and reducer version
    // say whether the state in it is current.
    const s = JSON.parse(readFileSync(path, 'utf8')) as {
      schema?: unknown;
      seq?: unknown;
      reducerVersion?: unknown;
      state?: S;
    };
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
 * @param root The state root.
 * @param reference The review: its repository and key.
 * @param options The
 * reducer that turns events into state, its initial state and version, and lock options.
 * @param options.reducer Turns events into state; without one the log has no state.
 * @param options.initial The state before any event.
 * @param options.reducerVersion The reducer version a snapshot must have been made by.
 * @param options.lock Lock options for appends.
 * @returns The
 * review's paths, and functions to read and append.
 */
export function openLog<S = unknown, E extends LoggedEvent = LoggedEvent>(
  root: string,
  reference: ReviewReference,
  {
    reducer = null,
    initial = {} as S,
    reducerVersion = 'none',
    lock: lockOptions,
  }: LogOptions<S, E> = {}
): EventLog<S, E> {
  const paths = reviewPaths(root, reference);

  /**
   * The state after the given events, from the snapshot when it is current.
   * @param events The whole log.
   * @returns The state, or undefined when the log has no reducer.
   */
  function stateFor(events: readonly E[]): S | undefined {
    if (!reducer) return;
    const seq = events.length;
    const cached = readSnapshot<S>(paths.snapshot, seq, reducerVersion);
    return cached === undefined ? reduceAll(events, reducer, initial) : cached;
  }

  /**
   * Reads the log, without changing it.
   * @returns The
   * committed events, the last sequence number, the state and anything a crash left behind.
   */
  function read(): LogRead<S, E> {
    const { events: logged, dropped } = parseLog(paths.log);
    // The log holds the events this log's callers wrote.
    const events = logged as E[];
    return { events, seq: events.length, state: stateFor(events), recovered: dropped };
  }

  /**
   * Appends a batch of events under the review's lock, all or none.
   * @param batch The events to append.
   * @param options An
   * operation ID that makes a retry safe, and the sequence number the log must still be at.
   * @param options.opId An operation ID that makes a retry safe.
   * @param options.expectSeq The sequence number the log must still be at.
   * @returns The new events' sequence numbers, whether this was a repeat,
   * the log's sequence number and state, and anything a crash left behind.
   */
  function append(
    batch: readonly EventInput[],
    { opId, expectSeq }: AppendOptions = {}
  ): AppendResult<S> {
    if (!Array.isArray(batch) || batch.length === 0)
      throw new StoreError(INVALID, 'append needs at least one event');
    const clean = batch.map((event: unknown, index) => checkEvent(event, index));
    const digest = digestOf(clean);
    checkOpId(opId);
    // Without an explicit ID, the append gets a unique one and is never
    // treated as a retry.
    const id = opId ?? `auto:${randomBytes(12).toString('hex')}`;

    mkdirSync(paths.dir, { recursive: true });
    return withLock(
      paths.lock,
      () => {
        const { events: logged, tornBytes, size, dropped } = parseLog(paths.log);
        // The log holds the events this log's callers wrote.
        const events = logged as E[];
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
        const [first] = earlier;
        if (first) {
          if (first.op.digest !== digest) {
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
        // The caller's events, which its reducer reads as its own event type.
        const added = clean.map((event, index): LoggedEvent => ({
          schema: EVENT_SCHEMA,
          seq: events.length + index + 1,
          at,
          op: { id, digest, index, size: clean.length },
          ...event,
        })) as E[];
        const fd = openSync(paths.log, 'a');
        try {
          writeSync(fd, added.map((event) => `${canonicalJson(event)}\n`).join(''));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }

        const all = [...events, ...added];
        let state: S | undefined;
        if (reducer) {
          const before = readSnapshot<S>(paths.snapshot, events.length, reducerVersion);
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
