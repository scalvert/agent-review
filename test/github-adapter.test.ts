// The GitHub adapter's thread and review calls, against recorded GraphQL
// responses. Nothing here reaches GitHub.
import { describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { githubAdapter } from '../src/adapters/github.ts';
import type { ChangeRef, ReviewDraft } from '../src/adapters/host.ts';
import { graphqlRecordings, recordedApi, recordedGh, restRecordings } from './github-recorded.ts';

const PR: ChangeRef = { repo: 'acme/widgets', key: '9' };
const HEAD = 'c'.repeat(40);
const recorded = graphqlRecordings();

/**
 * A GitHub adapter whose gh replays a script of recorded responses.
 * @param script The responses for each GraphQL operation, in order.
 * @returns The adapter and the requests it sent.
 */
function adapter(script: Record<string, unknown[]>) {
  const { gh, calls } = recordedGh(script);
  return { host: githubAdapter({ gh, api: recordedApi({}) }), calls };
}

/**
 * A matcher for an error whose message includes every given text.
 * @param texts What the message must include.
 * @returns The matcher, for assert.throws.
 */
const says =
  (...texts: string[]) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof Error, 'an Error is thrown');
    for (const text of texts) assert.ok(error.message.includes(text), error.message);
    return true;
  };

describe('changeState and eligibilityFacts', () => {
  test('go through the REST API as pullState and githubFacts do', () => {
    const host = githubAdapter({ api: recordedApi(restRecordings()), now: () => 't' });
    assert.equal(host.kind, 'github');
    assert.deepEqual(host.changeState({ repo: 'acme/widgets', key: '1' }), {
      state: 'merged',
      reason: null,
    });
    assert.equal(host.changeState({ repo: 'acme/widgets', key: '2' }).state, 'closed');
    assert.equal(host.changeState(PR).state, 'open');
    assert.equal(host.changeState({ repo: 'acme/widgets', key: 'feat/x' }).state, 'unknown');
    const facts = host.eligibilityFacts(PR);
    assert.equal(facts.head, HEAD);
    assert.deepEqual(facts.approvals, { count: 1, required: 1, ignored: [] });
    assert.deepEqual(facts.checks.required, ['test']);
    assert.equal(facts.observedAt, 't');
  });
});

describe('listThreads', () => {
  test('reads every page of threads and of comments', () => {
    const { host, calls } = adapter({
      PullRequestThreads: [recorded.threadsPage1, recorded.threadsPage2],
      ThreadComments: [recorded.threadComments],
    });
    const threads = host.listThreads(PR);
    assert.deepEqual(
      calls.map((c) => [c.operation, c.variables.cursor ?? null]),
      [
        ['PullRequestThreads', null],
        ['ThreadComments', 'Y29tbWVudDox'],
        ['PullRequestThreads', 'Y3Vyc29yOjE='],
      ]
    );
    assert.deepEqual(calls[0]?.variables, {
      owner: 'acme',
      name: 'widgets',
      number: 9,
      cursor: null,
    });
    assert.deepEqual(threads[0], {
      id: 'PRRT_kwDOAAABc1',
      path: 'src/app.ts',
      line: 12,
      author: 'reviewer',
      resolved: false,
      outdated: false,
      url: 'https://github.com/acme/widgets/pull/9#discussion_r101',
      comments: [
        {
          id: 'PRRC_kwDOAAABd1',
          author: 'reviewer',
          body: 'This can be null when the cache is cold.',
          createdAt: '2026-12-01T10:00:00Z',
          url: 'https://github.com/acme/widgets/pull/9#discussion_r101',
        },
        {
          id: 'PRRC_kwDOAAABd2',
          author: 'author',
          body: 'Good catch, fixing.',
          createdAt: '2026-12-01T11:00:00Z',
          url: 'https://github.com/acme/widgets/pull/9#discussion_r102',
        },
      ],
    });
    assert.deepEqual(
      threads.map((t) => [t.id, t.resolved]),
      [
        ['PRRT_kwDOAAABc1', false],
        ['PRRT_kwDOAAABc2', true],
        ['PRRT_kwDOAAABc3', false],
      ],
      'resolved threads are listed too, and marked'
    );
    const outdated = threads[2];
    assert.equal(outdated?.outdated, true);
    assert.equal(outdated?.line, 7, 'an outdated thread keeps its original line');
    assert.equal(outdated?.author, null, 'a deleted account has no login');
  });

  test('refuses a branch key or a malformed repository before calling gh', () => {
    const { host, calls } = adapter({});
    assert.throws(
      () => host.listThreads({ repo: 'acme/widgets', key: 'feat/x' }),
      says('"feat/x" is a branch')
    );
    assert.throws(() => host.listThreads({ repo: 'acme', key: '9' }), says('owner/name'));
    assert.equal(calls.length, 0);
  });

  test('reports a missing pull request, a gh failure, and output that is not JSON', () => {
    assert.throws(
      () => adapter({ PullRequestThreads: [recorded.notFound] }).host.listThreads(PR),
      says('PullRequestThreads', 'Could not resolve to a PullRequest')
    );
    assert.throws(
      () =>
        adapter({
          PullRequestThreads: [{ data: { repository: { pullRequest: null } } }],
        }).host.listThreads(PR),
      says('no pull request #9 in acme/widgets')
    );
    assert.throws(
      () =>
        adapter({
          PullRequestThreads: [new Error('gh: To get started with GitHub CLI, run gh auth login')],
        }).host.listThreads(PR),
      says('PullRequestThreads', 'gh auth login')
    );
    assert.throws(
      () => adapter({ PullRequestThreads: ['<html>'] }).host.listThreads(PR),
      says('not JSON')
    );
    assert.throws(
      () =>
        adapter({
          PullRequestThreads: [recorded.threadsPage1],
          ThreadComments: [{ data: { node: null } }],
        }).host.listThreads(PR),
      says('comments of thread PRRT_kwDOAAABc1')
    );
  });
});

describe('reply', () => {
  test('sends the text on standard input, never on the command line', () => {
    const body = 'Fixed in 1234567.\n\n$(rm -rf /) stays text';
    const { host, calls } = adapter({ ReplyToThread: [recorded.reply] });
    host.reply(PR, 'PRRT_kwDOAAABc1', body);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.variables, { threadId: 'PRRT_kwDOAAABc1', body });
  });

  test('refuses empty text or no thread without calling gh, and reports failures', () => {
    const { host, calls } = adapter({});
    assert.throws(() => host.reply(PR, 'PRRT_kwDOAAABc1', '  \n'), says('needs text'));
    assert.throws(() => host.reply(PR, '', 'ok'), says('thread ID'));
    assert.throws(() => host.reply({ ...PR, key: 'main' }, 'T', 'ok'), says('branch'));
    assert.equal(calls.length, 0);
    assert.throws(
      () => adapter({ ReplyToThread: [recorded.noSuchThread] }).host.reply(PR, 'PRRT_missing', 'x'),
      says('ReplyToThread', 'PRRT_missing')
    );
    assert.throws(
      () =>
        adapter({
          ReplyToThread: [{ data: { addPullRequestReviewThreadReply: null } }],
        }).host.reply(PR, 'PRRT_kwDOAAABc1', 'x'),
      says('reply to thread PRRT_kwDOAAABc1 was not created')
    );
  });
});

describe('resolve', () => {
  test('resolves the thread', () => {
    const { host, calls } = adapter({ ResolveThread: [recorded.resolve] });
    host.resolve(PR, 'PRRT_kwDOAAABc1');
    assert.deepEqual(
      calls.map((c) => [c.operation, c.variables]),
      [['ResolveThread', { threadId: 'PRRT_kwDOAAABc1' }]]
    );
  });

  test('fails when GitHub does not resolve it or does not know it', () => {
    assert.throws(
      () =>
        adapter({ ResolveThread: [recorded.resolveNotResolved] }).host.resolve(
          PR,
          'PRRT_kwDOAAABc1'
        ),
      says('was not resolved')
    );
    assert.throws(
      () => adapter({ ResolveThread: [recorded.noSuchThread] }).host.resolve(PR, 'PRRT_missing'),
      says('ResolveThread', "global id of 'PRRT_missing'")
    );
    assert.throws(
      () => adapter({ ResolveThread: [new Error('gh: HTTP 502')] }).host.resolve(PR, 'T'),
      says('HTTP 502')
    );
  });
});

/**
 * A review with a body and two line comments, one on a range.
 * @returns A fresh draft.
 */
const draft = (): ReviewDraft => ({
  commitId: HEAD,
  body: 'Reviewed with two lenses.\n\nOne more thing: the changelog is not updated.',
  comments: [
    {
      ref: 'F1',
      path: 'src/app.ts',
      line: 20,
      body: 'This reads the config before it is loaded.',
    },
    {
      ref: 'F2',
      path: 'src/app.ts',
      startLine: 38,
      line: 41,
      body: 'The retry loop never stops when the server keeps failing.',
    },
  ],
});

describe('submitReview', () => {
  test('submits one comment-only review and links each comment to its thread', () => {
    const { host, calls } = adapter({
      PullRequestForReview: [recorded.pullRequest],
      SubmitReview: [recorded.submitReview],
      PullRequestThreads: [recorded.threadsAfterReview],
    });
    const result = host.submitReview(PR, draft());
    assert.deepEqual(result, {
      url: 'https://github.com/acme/widgets/pull/9#pullrequestreview-201',
      threads: [
        {
          ref: 'F1',
          threadId: 'PRRT_kwDOAAABc6',
          url: 'https://github.com/acme/widgets/pull/9#discussion_r106',
        },
        {
          ref: 'F2',
          threadId: 'PRRT_kwDOAAABc7',
          url: 'https://github.com/acme/widgets/pull/9#discussion_r107',
        },
      ],
    });
    const submit = calls.find((c) => c.operation === 'SubmitReview');
    assert.ok(submit);
    assert.match(submit.query, /event: COMMENT/);
    assert.doesNotMatch(submit.query, /APPROVE|REQUEST_CHANGES/);
    assert.deepEqual(submit.variables, {
      pullRequestId: 'PR_kwDOAAABa9',
      commitOID: HEAD,
      body: draft().body,
      threads: [
        {
          path: 'src/app.ts',
          line: 20,
          side: 'RIGHT',
          body: 'This reads the config before it is loaded.',
        },
        {
          path: 'src/app.ts',
          line: 41,
          side: 'RIGHT',
          startLine: 38,
          startSide: 'RIGHT',
          body: 'The retry loop never stops when the server keeps failing.',
        },
      ],
    });
    assert.ok(
      !JSON.stringify(submit.variables).includes('F1'),
      'refs stay with the caller and never reach the host'
    );
  });

  test('a review with only a body links no threads', () => {
    const { host, calls } = adapter({
      PullRequestForReview: [recorded.pullRequest],
      SubmitReview: [recorded.submitReview],
    });
    const result = host.submitReview(PR, { commitId: HEAD, body: 'Looks fine.', comments: [] });
    assert.deepEqual(result.threads, []);
    assert.deepEqual(
      calls.map((c) => c.operation),
      ['PullRequestForReview', 'SubmitReview']
    );
  });

  test('refuses a draft that cannot be posted, before calling gh', () => {
    const { host, calls } = adapter({});
    const cases: [ReviewDraft, string][] = [
      [{ ...draft(), commitId: 'abc' }, 'full commit SHA'],
      [{ commitId: HEAD, body: ' ', comments: [] }, 'neither a body nor a line comment'],
      [{ ...draft(), comments: [draft().comments[0]!, draft().comments[0]!] }, 'appears twice'],
      [{ ...draft(), comments: [{ ...draft().comments[0]!, line: 0 }] }, 'has no line'],
      [{ ...draft(), comments: [{ ...draft().comments[0]!, path: '' }] }, 'has no path'],
      [{ ...draft(), comments: [{ ...draft().comments[0]!, body: '' }] }, 'has no text'],
      [{ ...draft(), comments: [{ ...draft().comments[0]!, ref: '' }] }, 'needs a ref'],
      [
        { ...draft(), comments: [{ ...draft().comments[0]!, startLine: 20 }] },
        'not before line 20',
      ],
      [
        {
          ...draft(),
          comments: Array.from({ length: 101 }, (_, index) => ({
            ref: `F${index}`,
            path: 'a',
            line: 1,
            body: 'b',
          })),
        },
        'at most 100',
      ],
    ];
    for (const [review, reason] of cases)
      assert.throws(() => host.submitReview(PR, review), says(reason));
    assert.equal(calls.length, 0);
  });

  test('refuses when the head moved, and posts nothing', () => {
    const moved = graphqlRecordings().pullRequest;
    moved.data.repository.pullRequest.headRefOid = 'd'.repeat(40);
    const { host, calls } = adapter({ PullRequestForReview: [moved] });
    assert.throws(() => host.submitReview(PR, draft()), says('a new round is needed'));
    assert.deepEqual(
      calls.map((c) => c.operation),
      ['PullRequestForReview']
    );
  });

  test('reports a review GitHub refused', () => {
    const { host } = adapter({
      PullRequestForReview: [recorded.pullRequest],
      SubmitReview: [recorded.staleCommit],
    });
    assert.throws(() => host.submitReview(PR, draft()), says('SubmitReview', 'commit_id'));
  });

  test('names the posted review when a thread cannot be found afterwards', () => {
    const { host } = adapter({
      PullRequestForReview: [recorded.pullRequest],
      SubmitReview: [recorded.submitReview],
      PullRequestThreads: [recorded.threadsPage2],
    });
    assert.throws(
      () => host.submitReview(PR, draft()),
      says('posted at https://github.com/acme/widgets/pull/9#pullrequestreview-201', '"F1"')
    );
  });
});
