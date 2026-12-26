// The host contract, run against the GitHub adapter with recorded
// responses, and proof that the contract fails when a field goes missing.
import { describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { githubAdapter } from '../src/adapters/github.ts';
import type { HostAdapter, ReviewDraft } from '../src/adapters/host.ts';
import {
  CONTRACT,
  type ContractSetup,
  HOST_FACTS,
  type Recorded,
  hostContract,
  shapeProblems,
} from './host-contract.ts';
import { graphqlRecordings, recordedApi, recordedGh, restRecordings } from './github-recorded.ts';

const HEAD = 'c'.repeat(40);

/**
 * A GitHub adapter that replays recordings, counting the mutations it sends.
 * @param script The GraphQL responses for each operation, in order.
 * @param rest The REST responses, by path.
 * @returns The adapter and its write count.
 */
function recorded(
  script: Record<string, unknown[]>,
  rest: Record<string, unknown> = restRecordings()
): Recorded {
  const { gh, calls } = recordedGh(script);
  return {
    adapter: githubAdapter({ gh, api: recordedApi(rest), now: () => '2026-12-26T00:00:00Z' }),
    writes: () => calls.filter((c) => /^\s*mutation\b/.test(c.query)).length,
  };
}

/**
 * The review the recordings accept at the head.
 * @returns The draft.
 */
const review = (): ReviewDraft => ({
  commitId: HEAD,
  body: 'Reviewed with two lenses.',
  comments: [
    { ref: 'F1', path: 'src/app.ts', line: 20, body: 'This reads the config before it is loaded.' },
    {
      ref: 'F2',
      path: 'src/app.ts',
      line: 41,
      body: 'The retry loop never stops when the server keeps failing.',
    },
  ],
});

const github: ContractSetup = {
  kind: 'github',
  change: { repo: 'acme/widgets', key: '9' },
  states: {
    open: { repo: 'acme/widgets', key: '9' },
    merged: { repo: 'acme/widgets', key: '1' },
    closed: { repo: 'acme/widgets', key: '2' },
  },
  facts: () => recorded({}),
  threads() {
    const r = graphqlRecordings();
    return {
      ...recorded({
        PullRequestThreads: [r.threadsPage1, r.threadsPage2],
        ThreadComments: [r.threadComments],
      }),
      unresolved: ['PRRT_kwDOAAABc1', 'PRRT_kwDOAAABc3'],
      resolved: ['PRRT_kwDOAAABc2'],
    };
  },
  reply: () => ({
    ...recorded({ ReplyToThread: [graphqlRecordings().reply] }),
    threadId: 'PRRT_kwDOAAABc1',
  }),
  resolve: () => ({
    ...recorded({ ResolveThread: [graphqlRecordings().resolve] }),
    threadId: 'PRRT_kwDOAAABc1',
  }),
  submit() {
    const r = graphqlRecordings();
    return {
      ...recorded({
        PullRequestForReview: [r.pullRequest],
        SubmitReview: [r.submitReview],
        PullRequestThreads: [r.threadsAfterReview],
      }),
      review: review(),
    };
  },
  staleSubmit: () => ({
    ...recorded({ PullRequestForReview: [graphqlRecordings().pullRequest] }),
    review: { ...review(), commitId: 'd'.repeat(40) },
  }),
  failing() {
    const down = new Error('gh: error connecting to api.github.com');
    const all = Object.fromEntries(
      [
        'PullRequestThreads',
        'ReplyToThread',
        'ResolveThread',
        'PullRequestForReview',
        'SubmitReview',
      ].map((name) => [name, [down]])
    );
    const rest = Object.fromEntries(
      Object.keys(restRecordings()).map((path) => [path, Object.assign(down, { status: null })])
    );
    return recorded(all, rest);
  },
};

hostContract(github);

/**
 * The GitHub setup with every adapter's results changed by a wrapper.
 * @param wrap Changes an adapter.
 * @returns The changed setup.
 */
function broken(wrap: (adapter: HostAdapter) => HostAdapter): ContractSetup {
  const wrapped =
    <T extends Recorded>(make: () => T) =>
    (): T => {
      const r = make();
      return { ...r, adapter: wrap(r.adapter) };
    };
  return {
    ...github,
    facts: wrapped(github.facts),
    threads: wrapped(github.threads),
    reply: wrapped(github.reply),
    resolve: wrapped(github.resolve),
    submit: wrapped(github.submit),
    staleSubmit: wrapped(github.staleSubmit),
    failing: wrapped(github.failing),
  };
}

/**
 * A copy of an object without one field, typed as the original so a broken
 * adapter can still be built.
 * @param value The object.
 * @param field The field to drop.
 * @returns The copy.
 */
function without<T extends object>(value: T, field: keyof T): T {
  const copy = { ...value };
  Reflect.deleteProperty(copy, field);
  return copy;
}

/**
 * Runs one contract check and returns the message it failed with.
 * @param name The check's name.
 * @param setup The setup to run it against.
 * @returns The failure's message.
 */
function failure(name: string, setup: ContractSetup): string {
  const check = CONTRACT.find((c) => c.name === name);
  assert.ok(check, `no contract check named ${name}`);
  try {
    check.run(setup);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail(`${name} passed for an adapter that breaks it`);
}

describe('the contract fails when an adapter drops a required field', () => {
  test('eligibility facts without approvals.required', () => {
    const setup = broken((adapter) => ({
      ...adapter,
      eligibilityFacts(change) {
        const facts = adapter.eligibilityFacts(change);
        delete facts.approvals.required;
        return facts;
      },
    }));
    assert.match(
      failure('eligibilityFacts has every field', setup),
      /approvals\.required is missing/
    );
  });

  test('a thread without resolved, or a comment without author', () => {
    const noResolved = broken((adapter) => ({
      ...adapter,
      listThreads: (change) => adapter.listThreads(change).map((t) => without(t, 'resolved')),
    }));
    assert.match(
      failure('listThreads lists every thread, marking the resolved ones', noResolved),
      /resolved is missing/
    );
    const noAuthor = broken((adapter) => ({
      ...adapter,
      listThreads: (change) =>
        adapter.listThreads(change).map((t) => ({
          ...t,
          comments: t.comments.map((c) => without(c, 'author')),
        })),
    }));
    assert.match(
      failure('listThreads lists every thread, marking the resolved ones', noAuthor),
      /comments\[0\]\.author is missing/
    );
  });

  test('a submitted review without its threads', () => {
    const setup = broken((adapter) => ({
      ...adapter,
      submitReview: (change, draft) => without(adapter.submitReview(change, draft), 'threads'),
    }));
    assert.match(
      failure('submitReview posts once and links a thread to each line comment', setup),
      /threads is missing/
    );
  });

  test('a change state without its reason', () => {
    const setup = broken((adapter) => ({
      ...adapter,
      changeState: (change) => ({ state: adapter.changeState(change).state }) as never,
    }));
    assert.match(failure('changeState reads open, merged and closed', setup), /reason is missing/);
  });
});

test('shapeProblems names each field that is missing or the wrong type', () => {
  assert.deepEqual(shapeProblems({ a: 1 }, { a: 'number', b: 'string' }), ['b is missing']);
  assert.deepEqual(shapeProblems({ a: null }, { a: 'number' }), ['a is null']);
  assert.deepEqual(shapeProblems({ a: [1] }, { a: 'string[]|null' }), ['a holds more than text']);
  assert.deepEqual(shapeProblems({ a: [{ b: 'x' }] }, { a: [{ b: 'number' }] }), [
    'a[0].b is string, not number',
  ]);
  const facts = githubAdapter({ api: recordedApi(restRecordings()) }).eligibilityFacts(
    github.change
  );
  assert.deepEqual(shapeProblems(facts, HOST_FACTS), []);
});
