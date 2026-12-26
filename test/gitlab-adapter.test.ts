// The GitLab adapter: how pipelines, approval rules and discussions map to
// the harness's facts and threads, and how each call fails. Every response
// is recorded; no test reaches GitLab.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { PIPELINE_CHECK, gitlabAdapter } from '../src/adapters/gitlab.ts';
import type { ReviewDraft } from '../src/adapters/host.ts';
import { MR, afterReview, gitlabRecordings, isPublished, recordedGlab } from './gitlab-recorded.ts';

const P = 'projects/acme%2Fwidgets';
const HEAD = 'c'.repeat(40);
const CHANGE = { repo: 'acme/widgets', key: '9' };
const THREAD = '6a9c1750b37d513a43987b574953fceb50b03ce7';

/**
 * An adapter over recordings, and the requests it sent.
 * @param responses The responses, by "METHOD path".
 * @param hostname The instance's host name, if any.
 * @returns The adapter and its calls.
 */
function adapterFor(responses: Record<string, unknown> = gitlabRecordings(), hostname?: string) {
  const { glab, calls } = recordedGlab(responses);
  return { adapter: gitlabAdapter({ glab, hostname, now: () => 'now' }), calls };
}

const review = (): ReviewDraft => ({
  commitId: HEAD,
  body: 'Reviewed with two lenses.',
  comments: [
    { ref: 'F1', path: 'src/app.ts', line: 20, body: 'This reads the config before it is loaded.' },
  ],
});

test('pipeline jobs become check runs, and the pipeline itself is the required check', () => {
  const rest = gitlabRecordings();
  rest[`GET ${P}/pipelines/77/jobs`] = [
    { name: 'lint', status: 'success', allow_failure: false },
    { name: 'test', status: 'failed', allow_failure: false },
    { name: 'flaky', status: 'failed', allow_failure: true },
    { name: 'deploy', status: 'manual', allow_failure: true },
    { name: 'e2e', status: 'running', allow_failure: false },
    { name: 'docs', status: 'canceled', allow_failure: false },
  ];
  rest[`GET ${MR}`].head_pipeline.status = 'failed';
  const facts = adapterFor(rest).adapter.eligibilityFacts(CHANGE);
  assert.deepEqual(facts.checks.required, [PIPELINE_CHECK]);
  assert.deepEqual(
    facts.checks.runs.map((r) => [r.name, r.headSha === HEAD, r.status, r.conclusion, r.source]),
    [
      ['lint', true, 'completed', 'success', 'job'],
      ['test', true, 'completed', 'failure', 'job'],
      ['flaky', true, 'completed', 'neutral', 'job'],
      ['deploy', true, 'waiting', null, 'job'],
      ['e2e', true, 'in_progress', null, 'job'],
      ['docs', true, 'completed', 'cancelled', 'job'],
      ['pipeline', true, 'completed', 'failure', 'pipeline'],
    ]
  );
});

test('no pipeline is required unless the project says pipelines must succeed', () => {
  const rest = gitlabRecordings();
  rest[`GET ${P}`].only_allow_merge_if_pipeline_succeeds = false;
  delete rest[`GET ${MR}`].head_pipeline;
  const facts = adapterFor(rest).adapter.eligibilityFacts(CHANGE);
  assert.deepEqual(facts.checks, { required: [], runs: [] });
});

test('a pipeline on another commit, such as merged results, is not the head', () => {
  const rest = gitlabRecordings();
  rest[`GET ${MR}`].head_pipeline.sha = 'f'.repeat(40);
  const runs = adapterFor(rest).adapter.eligibilityFacts(CHANGE).checks.runs;
  assert.ok(runs.length > 0);
  assert.ok(runs.every((r) => r.headSha === 'f'.repeat(40)));
});

test('approval rules add up to the required approvals, and only developers count', () => {
  const facts = adapterFor().adapter.eligibilityFacts(CHANGE);
  assert.deepEqual(facts.approvals, {
    count: 1,
    required: 2,
    ignored: [{ login: 'gus', permission: 'reporter' }],
  });

  // Without approval rules (GitLab Free), the merge request's own count applies.
  const free = gitlabRecordings();
  delete free[`GET ${MR}/approval_state`];
  assert.equal(adapterFor(free).adapter.eligibilityFacts(CHANGE).approvals.required, 1);

  // An approver whose access cannot be read does not count.
  const unknown = gitlabRecordings();
  delete unknown[`GET ${P}/members/all/5`];
  assert.deepEqual(adapterFor(unknown).adapter.eligibilityFacts(CHANGE).approvals.ignored, [
    { login: 'maria', permission: null },
    { login: 'gus', permission: 'reporter' },
  ]);
});

test('approvals count only when the project drops them on every push', () => {
  for (const config of [{ reset_approvals_on_push: false }, undefined]) {
    const rest = gitlabRecordings();
    if (config) rest[`GET ${P}/approvals`] = config;
    else delete rest[`GET ${P}/approvals`];
    const { approvals } = adapterFor(rest).adapter.eligibilityFacts(CHANGE);
    assert.equal(approvals.count, 0);
    assert.deepEqual(
      approvals.ignored?.map((index) => index.login),
      ['maria', 'gus']
    );
  }
});

test('the rest of the facts: commits, paths, author, target and branch protection', () => {
  const facts = adapterFor().adapter.eligibilityFacts(CHANGE);
  assert.equal(facts.observedAt, 'now');
  assert.equal(facts.head, HEAD);
  assert.deepEqual(facts.target, { ref: 'main', commit: 'a'.repeat(40) });
  assert.deepEqual(facts.author, { login: 'renovate-bot', type: 'Bot' });
  // GitLab names commit authors by email, not by account.
  assert.deepEqual(facts.commits, [
    { sha: HEAD, verified: true, reason: 'verified', author: null, committer: null },
  ]);
  assert.equal(facts.commitsComplete, true);
  assert.deepEqual(facts.changedPaths, ['package-lock.json', 'src/app.ts', 'src/old-name.ts']);
  assert.deepEqual(facts.branchProtection, {
    known: true,
    satisfied: true,
    mergeableState: 'mergeable',
  });

  const rest = gitlabRecordings();
  delete rest[`GET ${P}/repository/commits/${HEAD}/signature`];
  rest[`GET ${MR}`].detailed_merge_status = 'not_approved';
  const other = adapterFor(rest).adapter.eligibilityFacts(CHANGE);
  assert.deepEqual(other.commits[0]?.verified, false);
  assert.deepEqual(other.commits[0]?.reason, 'unsigned');
  assert.deepEqual(other.branchProtection, {
    known: true,
    satisfied: false,
    mergeableState: 'not_approved',
  });

  // An unprotected target branch is not protection satisfied.
  const open = gitlabRecordings();
  delete open[`GET ${P}/protected_branches/main`];
  assert.deepEqual(adapterFor(open).adapter.eligibilityFacts(CHANGE).branchProtection, {
    known: false,
    satisfied: null,
    mergeableState: 'mergeable',
  });
});

test('a failed request other than not-found is an error, not a missing fact', () => {
  const rest = gitlabRecordings();
  rest[`GET ${P}/approvals`] = Object.assign(new Error('glab: 500 (HTTP 500)'), { status: 500 });
  assert.throws(() => adapterFor(rest).adapter.eligibilityFacts(CHANGE), /HTTP 500/);
});

test('changeState names a locked merge request open and an unknown state unknown', () => {
  const rest = gitlabRecordings();
  rest[`GET ${MR}`].state = 'locked';
  assert.deepEqual(adapterFor(rest).adapter.changeState(CHANGE), { state: 'open', reason: null });
  rest[`GET ${MR}`].state = 'archived';
  assert.equal(adapterFor(rest).adapter.changeState(CHANGE).state, 'unknown');
  assert.deepEqual(adapterFor().adapter.changeState({ ...CHANGE, key: '404' }), {
    state: 'unknown',
    reason: 'glab: 404 Not Found (HTTP 404)',
  });
});

test('a nested group and a self-hosted instance reach the right project', () => {
  const { adapter, calls } = adapterFor({}, 'gitlab.example.com');
  adapter.changeState({ repo: 'team/sub/app', key: '3' });
  assert.deepEqual(calls, [
    {
      method: 'GET',
      path: 'projects/team%2Fsub%2Fapp/merge_requests/3',
      hostname: 'gitlab.example.com',
      body: undefined,
    },
  ]);
  assert.throws(() => adapter.listThreads({ repo: 'app', key: '3' }), /not a project/);
  assert.throws(() => adapter.listThreads({ repo: 'team/app', key: 'feat/x' }), /is a branch/);
});

test('listThreads keeps only diff discussions, skips system notes and marks moved ones outdated', () => {
  const threads = adapterFor().adapter.listThreads(CHANGE);
  assert.deepEqual(
    threads.map((t) => [
      t.id.slice(0, 6),
      t.path,
      t.line,
      t.resolved,
      t.outdated,
      t.comments.length,
    ]),
    [
      ['6a9c17', 'src/app.ts', 20, false, false, 3],
      ['3c5f2a', 'src/util.ts', 4, true, true, 1],
      ['0d1e2f', 'src/retry.ts', 8, false, false, 1],
    ]
  );
  assert.deepEqual(threads[0]?.comments[1], {
    id: '302',
    author: 'renovate-bot',
    body: 'It is loaded in main().',
    createdAt: '2026-12-20T11:00:00.000Z',
    url: 'https://gitlab.com/acme/widgets/-/merge_requests/9#note_302',
  });
  assert.equal(threads[0]?.url, 'https://gitlab.com/acme/widgets/-/merge_requests/9#note_301');
});

test('reply and resolve send their text as JSON on standard input', () => {
  const { adapter, calls } = adapterFor();
  adapter.reply(CHANGE, THREAD, 'Fixed in `main()`; see "loader".');
  adapter.resolve(CHANGE, THREAD);
  assert.deepEqual(
    calls.map((c) => [c.method, c.path, c.body]),
    [
      ['POST', `${MR}/discussions/${THREAD}/notes`, { body: 'Fixed in `main()`; see "loader".' }],
      ['PUT', `${MR}/discussions/${THREAD}`, { resolved: true }],
    ]
  );
  assert.throws(() => adapter.reply(CHANGE, ' ', 'x'), /thread ID/);
});

test('reply and resolve fail when GitLab does not confirm them', () => {
  const rest = gitlabRecordings();
  rest[`POST ${MR}/discussions/${THREAD}/notes`] = {};
  rest[`PUT ${MR}/discussions/${THREAD}`] = {
    id: THREAD,
    notes: [{ resolvable: true, resolved: false }],
  };
  const { adapter } = adapterFor(rest);
  assert.throws(() => adapter.reply(CHANGE, THREAD, 'Fixed.'), /was not created/);
  assert.throws(() => adapter.resolve(CHANGE, THREAD), /was not resolved/);
});

test('submitReview drafts each comment on the head and publishes them once', () => {
  const { adapter, calls } = adapterFor(afterReview());
  const result = adapter.submitReview(CHANGE, review());
  assert.deepEqual(result, {
    url: 'https://gitlab.com/acme/widgets/-/merge_requests/9#note_402',
    threads: [
      {
        ref: 'F1',
        threadId: 'bb22cc33dd44ee55ff66aa77bb88cc99dd00ee11',
        url: 'https://gitlab.com/acme/widgets/-/merge_requests/9#note_402',
      },
    ],
  });
  const writes = calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(
    writes.map((c) => [c.method, c.path, c.body]),
    [
      ['POST', `${MR}/draft_notes`, { note: 'Reviewed with two lenses.' }],
      [
        'POST',
        `${MR}/draft_notes`,
        {
          note: 'This reads the config before it is loaded.',
          position: {
            position_type: 'text',
            base_sha: 'a'.repeat(40),
            start_sha: 'a'.repeat(40),
            head_sha: HEAD,
            // The file was renamed, so its old path is the one before.
            old_path: 'src/old-name.ts',
            new_path: 'src/app.ts',
            new_line: 20,
          },
        },
      ],
      ['POST', `${MR}/draft_notes/bulk_publish`, {}],
    ]
  );
  assert.equal(calls.filter((c) => isPublished(c)).length, 1);
});

test('submitReview with only a body links no threads and gives the merge request', () => {
  const { adapter } = adapterFor(afterReview());
  assert.deepEqual(adapter.submitReview(CHANGE, { ...review(), comments: [] }), {
    url: 'https://gitlab.com/acme/widgets/-/merge_requests/9',
    threads: [],
  });
});

test('submitReview refuses while the user has unpublished drafts, which would go out with it', () => {
  const rest = afterReview();
  rest[`GET ${MR}/draft_notes`] = [{ id: 12, note: 'half-written' }];
  const { adapter, calls } = adapterFor(rest);
  assert.throws(() => adapter.submitReview(CHANGE, review()), /1 unpublished draft comments/);
  assert.equal(calls.filter((c) => c.method !== 'GET').length, 0);
});

test('submitReview deletes its drafts when one cannot be made, and publishes nothing', () => {
  const rest = afterReview();
  let posted = 0;
  const { glab, calls } = recordedGlab(rest);
  const failing = gitlabAdapter({
    glab(cliArguments, input) {
      if (
        cliArguments.at(-1) === `${MR}/draft_notes` &&
        cliArguments.includes('POST') &&
        ++posted === 2
      )
        throw new Error('glab: 400 Bad Request (HTTP 400): line_code is invalid');
      return glab(cliArguments, input);
    },
  });
  assert.throws(() => failing.submitReview(CHANGE, review()), /line_code is invalid/);
  assert.deepEqual(
    calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.path]),
    [
      ['POST', `${MR}/draft_notes`],
      ['DELETE', `${MR}/draft_notes/501`],
    ]
  );
});

test('submitReview checks the draft before calling GitLab', () => {
  const { adapter, calls } = adapterFor();
  assert.throws(
    () => adapter.submitReview(CHANGE, { ...review(), commitId: 'abc' }),
    /^Error: GitLab: the review cannot be submitted: commitId must be a full commit SHA$/
  );
  assert.throws(
    () => adapter.submitReview(CHANGE, { commitId: HEAD, body: ' ', comments: [] }),
    /neither a body nor a line comment/
  );
  assert.deepEqual(calls, []);
});

test('submitReview says so when it cannot find a posted thread', () => {
  const { adapter } = adapterFor();
  assert.throws(
    () =>
      adapter.submitReview(CHANGE, {
        ...review(),
        comments: [{ ref: 'F9', path: 'src/app.ts', line: 99, body: 'Gone.' }],
      }),
    /review was posted on .*merge_requests\/9, but the thread for comment "F9" was not found/
  );
});
