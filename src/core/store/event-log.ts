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
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { canonicalJson, digestOf } from "../digest.ts";
import { writeFileAtomic } from "./atomic.ts";
import { withLock } from "./lock.ts";
import type { LockOptions } from "./lock.ts";
import { reviewPaths } from "./paths.ts";
import type { ReviewPaths, ReviewRef } from "./paths.ts";
import { StoreError, CONFLICT, CORRUPT, INVALID, OP_ID_REUSED } from "./errors.ts";

export const EVENT_SCHEMA = "agent-review.event/v1";
export const SNAPSHOT_SCHEMA = "agent-review.snapshot/v1";

// An event as a caller hands it to append.
export interface EventInput {
  type: string;
  actor: string;
  data?: object;
}

// An event as the log holds it.
export interface LoggedEvent {
  schema: string;
  seq: number;
  at: string;
  op: { id: string; digest: string; index: number; size: number };
  type: string;
  actor: string;
  // The log is a boundary: data is JSON as whichever version of the harness
  // wrote the event, so its shape is the reader's to check.
  data: Record<string, any>;
}

// What a read or an append dropped from a crashed append.
export type Dropped = { kind: "partial-last-line"; bytes: number } | { kind: "partial-batch"; opId: string; events: number; of: number };

export type Reducer<S> = (state: S, event: LoggedEvent) => S;

export interface LogRead<S> {
  events: LoggedEvent[];
  seq: number;
  state: S;
  recovered: Dropped[];
}

export interface AppendResult<S> {
  seqs: number[];
  duplicate: boolean;
  seq: number;
  state: S;
  recovered: Dropped[];
}

export interface AppendOptions {
  opId?: string | undefined;
  expectSeq?: number | undefined;
}

// A log without a reducer has no state: S is undefined.
export interface EventLog<S> {
  paths: ReviewPaths;
  read(): LogRead<S>;
  append(batch: EventInput[], options?: AppendOptions): AppendResult<S>;
}

const TYPE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
const ACTOR = /^(human|agent|system):[^\s].*$/;

function checkEvent(e: EventInput, i: number): Required<EventInput> {
  const where = `event ${i + 1}`;
  if (!e || typeof e !== "object") throw new StoreError(INVALID, `${where}: must be an object`);
  if (typeof e.type !== "string" || !TYPE.test(e.type)) throw new StoreError(INVALID, `${where}: type must look like "review.started", got ${JSON.stringify(e.type)}`);
  if (typeof e.actor !== "string" || !ACTOR.test(e.actor)) throw new StoreError(INVALID, `${where}: actor must be human:<name>, agent:<runtime> or system:<name>, got ${JSON.stringify(e.actor)}`);
  if (e.data !== undefined && (e.data === null || typeof e.data !== "object" || Array.isArray(e.data))) throw new StoreError(INVALID, `${where}: data must be an object`);
  return { type: e.type, actor: e.actor, data: e.data ?? {} };
}

// Read every complete line. A final line with no newline is a partial write
// from a crash; anything else that does not parse is corruption.
function parseLog(path: string): { events: LoggedEvent[]; tornBytes: number; size: number; dropped: Dropped[] } {
  if (!existsSync(path)) return { events: [], tornBytes: 0, size: 0, dropped: [] };
  const bytes = readFileSync(path);
  const end = bytes.lastIndexOf(0x0a) + 1;
  const events: LoggedEvent[] = [];
  const offsets: number[] = [];
  const lines: string[] = [];
  for (let at = 0; at < end; ) {
    const nl = bytes.indexOf(0x0a, at);
    offsets.push(at);
    lines.push(bytes.subarray(at, nl).toString("utf8"));
    at = nl + 1;
  }
  lines.forEach((line, i) => {
    let e: LoggedEvent | null;
    try {
      e = JSON.parse(line);
    } catch {
      throw new StoreError(CORRUPT, `${path}: line ${i + 1} is not JSON; the log is corrupt, and nothing was changed`, { path, line: i + 1 });
    }
    if (e?.schema !== EVENT_SCHEMA) throw new StoreError(CORRUPT, `${path}: line ${i + 1} has schema ${JSON.stringify(e?.schema)}, expected ${EVENT_SCHEMA}`, { path, line: i + 1 });
    if (e.seq !== i + 1) throw new StoreError(CORRUPT, `${path}: line ${i + 1} has seq ${e.seq}; sequence numbers must run 1, 2, 3 with no gaps`, { path, line: i + 1 });
    events.push(e);
  });
  const dropped: Dropped[] = [];
  const tornBytes = bytes.length - end;
  if (tornBytes) dropped.push({ kind: "partial-last-line", bytes: tornBytes });
  // A batch is written in one write. If its last events are missing, the
  // append crashed before it returned, so none of the batch counts.
  let size = end;
  const last = events.at(-1);
  if (last && last.op.index + 1 < last.op.size) {
    const first = events.findIndex((e) => e.op.id === last.op.id && e.op.digest === last.op.digest);
    dropped.push({ kind: "partial-batch", opId: last.op.id, events: events.length - first, of: last.op.size });
    // first is a real index: the last event belongs to its own batch.
    size = offsets[first] as number;
    events.splice(first);
  }
  return { events, tornBytes: bytes.length - size, size, dropped };
}

function reduceAll<S>(events: LoggedEvent[], reducer: Reducer<S>, initial: S): S {
  return events.reduce((state, e) => reducer(state, e), structuredClone(initial));
}

// The snapshot is a cache this module wrote, so its state has the reducer's type.
function readSnapshot<S>(path: string, seq: number, reducerVersion: string): S | undefined {
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    if (s.schema === SNAPSHOT_SCHEMA && s.seq === seq && s.reducerVersion === reducerVersion) return s.state;
  } catch {}
  return undefined;
}

export function openLog(root: string, ref: ReviewRef, options?: { lock?: LockOptions | undefined }): EventLog<undefined>;
export function openLog<S>(root: string, ref: ReviewRef, options: { reducer: Reducer<S>; initial: S; reducerVersion?: string | undefined; lock?: LockOptions | undefined }): EventLog<S>;
export function openLog<S>(
  root: string,
  ref: ReviewRef,
  { reducer = null, initial, reducerVersion = "none", lock: lockOptions }: { reducer?: Reducer<S> | null; initial?: S; reducerVersion?: string | undefined; lock?: LockOptions | undefined } = {},
): EventLog<S | undefined> {
  const paths = reviewPaths(root, ref);

  // The overloads pass initial whenever they pass a reducer.
  function stateFor(events: LoggedEvent[]): S | undefined {
    if (!reducer) return undefined;
    const seq = events.length;
    const cached = readSnapshot<S>(paths.snapshot, seq, reducerVersion);
    return cached !== undefined ? cached : reduceAll(events, reducer, initial as S);
  }

  function read(): LogRead<S | undefined> {
    const { events, dropped } = parseLog(paths.log);
    return { events, seq: events.length, state: stateFor(events), recovered: dropped };
  }

  function append(batch: EventInput[], { opId, expectSeq }: AppendOptions = {}): AppendResult<S | undefined> {
    if (!Array.isArray(batch) || batch.length === 0) throw new StoreError(INVALID, "append needs at least one event");
    const clean = batch.map(checkEvent);
    const digest = digestOf(clean);
    if (opId !== undefined && (typeof opId !== "string" || opId.length === 0 || opId.length > 200)) throw new StoreError(INVALID, "opId must be a nonempty string of at most 200 characters");
    // Without an explicit ID, the append gets a unique one and is never
    // treated as a retry.
    const id = opId ?? `auto:${randomBytes(12).toString("hex")}`;

    mkdirSync(paths.dir, { recursive: true });
    return withLock(
      paths.lock,
      () => {
        const { events, tornBytes, size, dropped } = parseLog(paths.log);
        const recovered = dropped;
        if (tornBytes) {
          const fd = openSync(paths.log, "r+");
          try {
            ftruncateSync(fd, size);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        }

        const earlier = events.filter((e) => e.op.id === id);
        if (earlier.length) {
          if (earlier[0]?.op.digest !== digest) {
            throw new StoreError(OP_ID_REUSED, `operation ${id} was already used for different events; use a new operation ID`, { opId: id });
          }
          return { seqs: earlier.map((e) => e.seq), duplicate: true, seq: events.length, state: stateFor(events), recovered };
        }
        if (expectSeq !== undefined && expectSeq !== events.length) {
          throw new StoreError(CONFLICT, `the log moved: expected seq ${expectSeq}, found ${events.length}. Read it again and retry.`, { expectSeq, seq: events.length });
        }

        const at = new Date().toISOString();
        const added = clean.map((e, i): LoggedEvent => ({
          schema: EVENT_SCHEMA,
          seq: events.length + i + 1,
          at,
          op: { id, digest, index: i, size: clean.length },
          ...e,
        }));
        const fd = openSync(paths.log, "a");
        try {
          writeSync(fd, added.map((e) => `${canonicalJson(e)}\n`).join(""));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }

        const all = [...events, ...added];
        let state: S | undefined;
        if (reducer) {
          const before = readSnapshot<S>(paths.snapshot, events.length, reducerVersion);
          state = before !== undefined ? added.reduce<S>((s, e) => reducer(s, e), before) : reduceAll(all, reducer, initial as S);
          writeFileAtomic(paths.snapshot, `${JSON.stringify({ schema: SNAPSHOT_SCHEMA, reducerVersion, seq: all.length, state }, null, 2)}\n`);
        }
        return { seqs: added.map((e) => e.seq), duplicate: false, seq: all.length, state, recovered };
      },
      lockOptions,
    );
  }

  return { paths, read, append };
}
