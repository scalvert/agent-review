// The contract every host adapter must pass. Each adapter's test file calls
// hostContract() with recorded responses for the same situations, so GitHub
// and GitLab are held to one shape. A shape problem names the field.
import { describe, test } from 'vitest';
import assert from 'node:assert/strict';
import type { ChangeRef, HostAdapter, HostKind, ReviewDraft } from '../src/adapters/host.ts';

/**
 * A field's expected type. A string names a type, with |null when it may be
 * null; an object describes a nested object; a one-element array describes
 * a list of that element.
 */
export type Shape = string | [Shape] | { [field: string]: Shape };

/**
 * Every way a value differs from a shape, each naming the field's path.
 * @param value The value.
 * @param shape What it must look like.
 * @param where The path to the value, for messages.
 * @returns The problems; empty when the value fits.
 */
export function shapeProblems(value: unknown, shape: Shape, where = ''): string[] {
  const name = where || 'the value';
  if (typeof shape === 'string') {
    const allowed = new Set(shape.split('|'));
    if (value === null) return allowed.has('null') ? [] : [`${name} is null`];
    if (allowed.has('string[]')) {
      if (!Array.isArray(value)) return [`${name} is not a list`];
      return value.every((v) => typeof v === 'string') ? [] : [`${name} holds more than text`];
    }
    const actual = Array.isArray(value) ? 'array' : typeof value;
    return allowed.has(actual) ? [] : [`${name} is ${actual}, not ${shape}`];
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) return [`${name} is not a list`];
    return value.flatMap((item, index) => shapeProblems(item, shape[0], `${name}[${index}]`));
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return [`${name} is not an object`];
  return Object.entries(shape).flatMap(([field, inner]) => {
    const path = where ? `${where}.${field}` : field;
    return Object.hasOwn(value, field)
      ? shapeProblems((value as Record<string, unknown>)[field], inner, path)
      : [`${path} is missing`];
  });
}

export const CHANGE_STATE: Shape = { state: 'string', reason: 'string|null' };

export const HOST_FACTS: Shape = {
  observedAt: 'string',
  target: { ref: 'string', commit: 'string' },
  head: 'string',
  author: { login: 'string|null', type: 'string|null' },
  commits: [
    {
      sha: 'string',
      verified: 'boolean',
      reason: 'string|null',
      author: 'string|null',
      committer: 'string|null',
    },
  ],
  commitsComplete: 'boolean',
  changedPaths: 'string[]',
  checks: {
    required: 'string[]|null',
    runs: [
      {
        name: 'string',
        headSha: 'string',
        status: 'string',
        conclusion: 'string|null',
        source: 'string',
      },
    ],
  },
  approvals: {
    count: 'number',
    required: 'number',
    ignored: [{ login: 'string', permission: 'string|null' }],
  },
  branchProtection: { known: 'boolean', satisfied: 'boolean|null', mergeableState: 'string|null' },
};

export const THREAD: Shape = {
  id: 'string',
  path: 'string',
  line: 'number|null',
  author: 'string|null',
  resolved: 'boolean',
  outdated: 'boolean',
  url: 'string',
  comments: [
    { id: 'string', author: 'string|null', body: 'string', createdAt: 'string', url: 'string' },
  ],
};

export const SUBMITTED_REVIEW: Shape = {
  url: 'string',
  threads: [{ ref: 'string', threadId: 'string', url: 'string' }],
};

/**
 * An adapter set up with recorded responses for one situation, and a count
 * of the writes it has sent to the host.
 */
export interface Recorded {
  adapter: HostAdapter;
  writes: () => number;
}

/**
 * The recorded situations an adapter's test supplies to the contract. Each
 * call returns a fresh adapter.
 *
 * - change: the change every situation is about.
 * - states: a change that is open, one merged and one closed.
 * - facts: answers changeState and eligibilityFacts.
 * - threads: threads on change, some unresolved and at least one resolved,
 *   one with several comments, with the IDs of each kind in listed order.
 * - reply and resolve: a thread on change that accepts the write.
 * - submit: a review the host accepts at change's head.
 * - staleSubmit: a review at a head the change is no longer at.
 * - failing: every call to the host fails.
 */
export interface ContractSetup {
  kind: HostKind;
  change: ChangeRef;
  states: { open: ChangeRef; merged: ChangeRef; closed: ChangeRef };
  facts(): Recorded;
  threads(): Recorded & { unresolved: string[]; resolved: string[] };
  reply(): Recorded & { threadId: string };
  resolve(): Recorded & { threadId: string };
  submit(): Recorded & { review: ReviewDraft };
  staleSubmit(): Recorded & { review: ReviewDraft };
  failing(): Recorded;
}

/**
 * One check in the contract.
 */
export interface ContractCheck {
  name: string;
  run(setup: ContractSetup): void;
}

/**
 * Asserts a value fits a shape, naming every field that does not.
 * @param value The value.
 * @param shape The shape.
 * @param what What the value is, for the message.
 */
function assertShape(value: unknown, shape: Shape, what: string): void {
  const problems = shapeProblems(value, shape);
  assert.deepEqual(problems, [], `${what}: ${problems.join('; ')}`);
}

export const CONTRACT: ContractCheck[] = [
  {
    name: 'changeState reads open, merged and closed',
    run(setup) {
      const { adapter } = setup.facts();
      for (const state of ['open', 'merged', 'closed'] as const) {
        const result = adapter.changeState(setup.states[state]);
        assertShape(result, CHANGE_STATE, 'changeState');
        assert.deepEqual(result, { state, reason: null });
      }
    },
  },
  {
    name: 'changeState is unknown with a reason for a branch key or a failed lookup',
    run(setup) {
      const branch = setup.facts().adapter.changeState({ ...setup.change, key: 'feat/x' });
      assert.equal(branch.state, 'unknown');
      assert.ok(branch.reason, 'a branch key has a reason');
      const failed = setup.failing().adapter.changeState(setup.change);
      assertShape(failed, CHANGE_STATE, 'changeState');
      assert.equal(failed.state, 'unknown');
      assert.ok(failed.reason, 'a failed lookup has a reason');
    },
  },
  {
    name: 'eligibilityFacts has every field',
    run(setup) {
      assertShape(setup.facts().adapter.eligibilityFacts(setup.change), HOST_FACTS, 'facts');
    },
  },
  {
    name: 'listThreads lists every thread, marking the resolved ones',
    run(setup) {
      const { adapter, writes, unresolved, resolved } = setup.threads();
      const threads = adapter.listThreads(setup.change);
      for (const thread of threads) assertShape(thread, THREAD, `thread ${thread.id}`);
      assert.deepEqual(
        threads.filter((t) => !t.resolved).map((t) => t.id),
        unresolved
      );
      assert.deepEqual(
        threads.filter((t) => t.resolved).map((t) => t.id),
        resolved
      );
      for (const thread of threads) {
        assert.ok(thread.comments.length > 0, `thread ${thread.id} has comments`);
        assert.equal(thread.author, thread.comments[0]?.author ?? null, 'author opened it');
        const times = thread.comments.map((c) => c.createdAt);
        assert.deepEqual(
          times,
          times.toSorted((a, b) => Date.parse(a) - Date.parse(b)),
          `thread ${thread.id} lists oldest first`
        );
      }
      assert.ok(
        threads.some((t) => t.comments.length > 1),
        'a thread with several comments lists them all'
      );
      assert.equal(writes(), 0, 'listing writes nothing');
    },
  },
  {
    name: 'reply writes once, and refuses empty text without writing',
    run(setup) {
      const { adapter, writes, threadId } = setup.reply();
      assert.throws(() => adapter.reply(setup.change, threadId, '  '));
      assert.equal(writes(), 0);
      assert.equal(adapter.reply(setup.change, threadId, 'Fixed.'), undefined);
      assert.equal(writes(), 1);
    },
  },
  {
    name: 'resolve writes once',
    run(setup) {
      const { adapter, writes, threadId } = setup.resolve();
      assert.equal(adapter.resolve(setup.change, threadId), undefined);
      assert.equal(writes(), 1);
    },
  },
  {
    name: 'submitReview posts once and links a thread to each line comment',
    run(setup) {
      const { adapter, writes, review } = setup.submit();
      const result = adapter.submitReview(setup.change, review);
      assertShape(result, SUBMITTED_REVIEW, 'submitReview');
      assert.deepEqual(
        result.threads.map((t) => t.ref),
        review.comments.map((c) => c.ref)
      );
      assert.equal(new Set(result.threads.map((t) => t.threadId)).size, result.threads.length);
      assert.equal(writes(), 1, 'one review');
    },
  },
  {
    name: 'submitReview refuses a stale head without writing',
    run(setup) {
      const { adapter, writes, review } = setup.staleSubmit();
      assert.throws(() => adapter.submitReview(setup.change, review), /new round/);
      assert.equal(writes(), 0);
    },
  },
  {
    name: 'a failing host is an error, not an empty answer',
    run(setup) {
      const { adapter } = setup.failing();
      const review: ReviewDraft = { commitId: 'c'.repeat(40), body: 'b', comments: [] };
      assert.throws(() => adapter.eligibilityFacts(setup.change), Error);
      assert.throws(() => adapter.listThreads(setup.change), Error);
      assert.throws(() => adapter.reply(setup.change, 'T1', 'Fixed.'), Error);
      assert.throws(() => adapter.resolve(setup.change, 'T1'), Error);
      assert.throws(() => adapter.submitReview(setup.change, review), Error);
    },
  },
];

/**
 * Registers the contract's checks as tests for one adapter.
 * @param setup The adapter's recorded situations.
 */
export function hostContract(setup: ContractSetup): void {
  describe(`host contract: ${setup.kind}`, () => {
    for (const check of CONTRACT) test(check.name, () => check.run(setup));
  });
}
