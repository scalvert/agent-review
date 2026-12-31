// review post and the threads commands, run in process with a GitHub adapter
// whose gh replays recorded responses, so no test reaches a real code host.
import { describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { githubAdapter } from '../src/adapters/github.ts';
import { addedLines } from '../src/adapters/git.ts';
import type { HostAdapter, HostRunner } from '../src/adapters/host.ts';
import { main } from '../src/cli/run.ts';
import { openReview, type Review } from '../src/index.ts';
import { graphqlRecordings, recordedGh, type GhCall } from './github-recorded.ts';
import { finding, gitRepository, stateRoot, type GitRepository } from './helpers.ts';

const REPO = 'acme/widgets';
const KEY = '9';
const AGENT = 'agent:test';
const OPUS = 'anthropic/opus';
const GPT = 'openai/gpt-5.5';
const POSTING = { version: 1, actions: { post: true } };

/**
 * One in-process run: its exit code, output, and parsed JSON.
 */
interface Ran {
  status: number;
  stdout: string;
  stderr: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON parsed from the CLI's output
  json: any;
}

/**
 * A host for main() that counts how often a command asked for it.
 */
interface CountedHost {
  host: (target: string) => HostAdapter;
  chosen: () => number;
}

/**
 * Wraps an adapter so a test can tell whether a command chose a host at all.
 * @param adapter The adapter.
 * @returns The host factory and its count.
 */
function counted(adapter: HostAdapter): CountedHost {
  let n = 0;
  return {
    host: () => {
      n += 1;
      return adapter;
    },
    chosen: () => n,
  };
}

/**
 * Runs one command in process, in the repository, with JSON output.
 * @param repository The repository.
 * @param state The state root.
 * @param cliArguments The command and its options.
 * @param io The host, and stdin.
 * @param io.host Chooses the host adapter.
 * @param io.stdin Reads standard input.
 * @returns The exit code, output and parsed JSON.
 */
function run(
  repository: GitRepository,
  state: string,
  cliArguments: string[],
  io: { host: (target: string) => HostAdapter; stdin?: () => string }
): Ran {
  let stdout = '';
  let stderr = '';
  const status = main(
    [
      ...cliArguments,
      '--repo',
      REPO,
      '--key',
      KEY,
      '--target',
      'main',
      '--state',
      state,
      '--cwd',
      repository.dir,
      '--actor',
      AGENT,
      '--json',
    ],
    {
      env: {},
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
      ...io,
    }
  );
  let json: unknown = null;
  try {
    json = JSON.parse(status === 0 ? stdout : stderr);
  } catch {
    // Not JSON: a usage error.
  }
  return { status, stdout, stderr, json };
}

const mutations = (calls: GhCall[]): GhCall[] =>
  calls.filter((c) => /^\s*mutation\b/.test(c.query));

// ---------------------------------------------------------------------------
// review post

/**
 * A repository whose feature branch adds src/app.js, and a review of it.
 * @param policy The policy on main.
 * @returns The repository, its head, the state root and the review.
 */
function reviewed(policy: unknown = POSTING) {
  const repository = gitRepository(policy);
  repository.write(
    'src/app.js',
    ['const a = 1;', 'load(config);', 'read(config);', 'retry();', ''].join('\n')
  );
  const head = repository.commit('add the app');
  const state = stateRoot();
  const review = openReview(state, { repo: REPO, key: KEY });
  review.start({
    git: repository.adapter,
    targetRef: 'main',
    head,
    lenses: ['security'],
    actor: AGENT,
  });
  return { repo: repository, head, state, review };
}

// Three findings: two on lines the change adds, one on a line it does not.
const ON_LINE_2 = finding(1, {
  title: 'The config is read before it is loaded',
  file: 'src/app.js',
  line: 3,
  precondition: 'the cache is cold',
  scenario: 'read() sees undefined and the request fails',
  evidence: 'load() is async and is not awaited on line 2',
});
const ON_LINE_4 = finding(2, {
  title: 'The retry loop never stops',
  file: 'src/app.js',
  line: 4,
  scenario: 'a server that keeps failing hangs the client',
  evidence: 'retry() has no limit',
});
const OFF_THE_DIFF = finding(3, {
  title: 'The README still names the old flag',
  file: 'README.md',
  line: 9,
  scenario: 'people copy a flag that no longer exists',
  evidence: 'README.md line 9',
});

/**
 * Runs the panel, verifies every candidate across families and reports.
 * @param review The review.
 * @param head The head.
 */
function report(review: Review, head: string): void {
  review.recordRun({
    slot: 'correctness',
    status: 'ok',
    model: OPUS,
    head,
    actor: AGENT,
    findings: [ON_LINE_2, ON_LINE_4],
  });
  review.recordRun({
    slot: 'security',
    status: 'ok',
    model: GPT,
    head,
    actor: AGENT,
    findings: [OFF_THE_DIFF],
  });
  review.advance({ actor: AGENT });
  for (const [candidate, verifier] of [
    [1, GPT],
    [2, GPT],
    [3, OPUS],
  ] as const) {
    for (const [kind, label] of [
      ['finding-verification', 'confirmed'],
      ['finding-severity', 'should-fix'],
      ['finding-origin', 'introduced'],
      ['finding-triage', 'agent-fixable'],
    ]) {
      review.decide({
        candidate,
        kind,
        label,
        probability: 0.9,
        rationale: 'r',
        verifier: { model: verifier },
        head,
        actor: AGENT,
      });
    }
  }
  review.report({ actor: AGENT });
}

/**
 * A fake gh for one pull request at a head, answering in the shape of the
 * recorded responses: the submitted review's comments come back, and each
 * opens a thread.
 * @param head The pull request's head.
 * @returns The runner and every request it received.
 */
function pullRequestAt(head: string): { gh: HostRunner; calls: GhCall[] } {
  const calls: GhCall[] = [];
  const opened: { path: string; line: number; body: string }[] = [];
  const gh: HostRunner = (cliArguments, input = '') => {
    const request = JSON.parse(input) as GhCall;
    const operation = /^\s*(?:query|mutation)\s+(\w+)/.exec(request.query)?.[1] ?? '';
    calls.push({ ...request, operation });
    const recorded = graphqlRecordings();
    const answer = (data: unknown): string => JSON.stringify({ data });
    switch (operation) {
      case 'PullRequestForReview': {
        const r = recorded.pullRequest;
        r.data.repository.pullRequest.headRefOid = head;
        return JSON.stringify(r);
      }
      case 'SubmitReview': {
        const threads = request.variables.threads as typeof opened;
        opened.push(...threads);
        const r = recorded.submitReview;
        r.data.addPullRequestReview.pullRequestReview.comments.nodes = threads.map((t, index) => ({
          id: `PRRC_new${index}`,
          path: t.path,
          body: t.body,
        }));
        return JSON.stringify(r);
      }
      case 'PullRequestThreads': {
        return answer({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: opened.map((t, index) => ({
                  id: `PRRT_new${index}`,
                  isResolved: false,
                  isOutdated: false,
                  path: t.path,
                  line: t.line,
                  originalLine: t.line,
                  comments: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: `PRRC_new${index}`,
                        author: { login: 'agent-bot' },
                        body: t.body,
                        createdAt: '2026-12-26T00:00:00Z',
                        url: `https://github.com/acme/widgets/pull/9#discussion_r${200 + index}`,
                      },
                    ],
                  },
                })),
              },
            },
          },
        });
      }
      default: {
        throw new Error(`no recorded response for gh ${cliArguments.join(' ')} ${operation}`);
      }
    }
  };
  return { gh, calls };
}

const REVIEW_URL = 'https://github.com/acme/widgets/pull/9#pullrequestreview-201';

describe('review post', () => {
  test('posts one comment-only review: two line comments, the third finding in the body', () => {
    const { repo, head, state, review } = reviewed();
    report(review, head);
    const pr = pullRequestAt(head);
    const host = counted(githubAdapter({ gh: pr.gh }));

    const first = run(repo, state, ['review', 'post'], host);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.json.posted, true);
    assert.equal(first.json.url, REVIEW_URL);
    assert.equal(first.json.comments, 2);
    assert.equal(first.json.inBody, 1);

    const submits = pr.calls.filter((c) => c.operation === 'SubmitReview');
    assert.equal(submits.length, 1);
    const sent = submits[0]?.variables as {
      commitOID: string;
      body: string;
      threads: { path: string; line: number; body: string }[];
    };
    // Comment-only: the mutation's event is fixed to COMMENT.
    assert.match(submits[0]?.query ?? '', /event: COMMENT/);
    assert.equal(sent.commitOID, head);
    assert.deepEqual(
      sent.threads.map((t) => [t.path, t.line]),
      [
        ['src/app.js', 3],
        ['src/app.js', 4],
      ]
    );
    assert.match(sent.threads[0]?.body ?? '', /The config is read before it is loaded/);
    assert.match(sent.threads[0]?.body ?? '', /When the cache is cold: read\(\) sees undefined/);
    assert.match(sent.body, /The README still names the old flag \(`README\.md:9`\)/);
    assert.match(sent.body, /lenses: correctness, security; model families: anthropic, openai/);
    assert.doesNotMatch(sent.body, /The retry loop never stops/);
    // Nothing the harness uses internally reaches the host.
    for (const text of [sent.body, ...sent.threads.map((t) => t.body)]) {
      assert.doesNotMatch(text, /\b(finding|candidate) \d/i);
      assert.doesNotMatch(text, /\bF\d+\b/);
    }

    // Each finding is linked to the thread that carries it, as review link does.
    const findings = review.read().findings;
    const byTitle = (title: string) => findings.find((f) => f.title === title);
    assert.deepEqual(byTitle(ON_LINE_2.title)?.thread?.id, 'PRRT_new0');
    assert.deepEqual(byTitle(ON_LINE_4.title)?.thread?.id, 'PRRT_new1');
    assert.deepEqual(byTitle(OFF_THE_DIFF.title)?.thread?.url, REVIEW_URL);

    // A second run posts nothing, does not call the host, and prints the first URL.
    const second = run(repo, state, ['review', 'post'], host);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.json.posted, false);
    assert.equal(second.json.url, REVIEW_URL);
    assert.equal(host.chosen(), 1);
    assert.equal(pr.calls.filter((c) => c.operation === 'SubmitReview').length, 1);
  });

  test('refuses when the trusted policy leaves actions.post off, naming the policy', () => {
    const { repo, head, state, review } = reviewed({ version: 1 });
    report(review, head);
    const pr = pullRequestAt(head);
    const host = counted(githubAdapter({ gh: pr.gh }));
    const r = run(repo, state, ['review', 'post'], host);
    assert.equal(r.status, 1);
    assert.equal(r.json.error.code, 'workflow/refused');
    assert.equal(r.json.error.reasons[0].code, 'post-disabled');
    assert.match(r.json.error.reasons[0].message, /ptal\.json at main/);
    assert.equal(host.chosen(), 0);
    assert.equal(pr.calls.length, 0);
  });

  test('refuses when the target turned posting off after the review started', () => {
    const { repo, head, state, review } = reviewed();
    report(review, head);
    repo.git('checkout', '-q', 'main');
    repo.write('ptal.json', JSON.stringify({ version: 1, actions: { post: false } }));
    repo.commit('stop posting');
    const pr = pullRequestAt(head);
    const host = counted(githubAdapter({ gh: pr.gh }));
    const r = run(repo, state, ['review', 'post'], host);
    assert.equal(r.status, 1);
    assert.equal(r.json.error.reasons[0].code, 'post-disabled');
    assert.match(r.json.error.reasons[0].message, /trusted policy, ptal\.json at main/);
    assert.equal(pr.calls.length, 0);
  });

  test('refuses until the review is reported', () => {
    const { repo, head, state } = reviewed();
    const pr = pullRequestAt(head);
    const host = counted(githubAdapter({ gh: pr.gh }));
    const r = run(repo, state, ['review', 'post'], host);
    assert.equal(r.status, 1);
    assert.equal(r.json.error.reasons[0].code, 'not-reported');
    assert.match(r.json.error.reasons[0].message, /the review is reviewing/);
    assert.equal(host.chosen(), 0);
  });

  test('refuses when the pull request moved past the head the report was made at', () => {
    const { repo, head, state, review } = reviewed();
    report(review, head);
    const pr = pullRequestAt('d'.repeat(40));
    const r = run(repo, state, ['review', 'post'], counted(githubAdapter({ gh: pr.gh })));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a new round is needed/);
    assert.equal(mutations(pr.calls).length, 0);
    assert.ok(review.read().findings.every((f) => f.thread === null));
  });
});

test('addedLines reads the lines a diff adds, by path', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1 +1 @@',
    '-1',
    '+2',
    '@@ -5,0 +6,2 @@',
    '+x',
    '+y',
    'diff --git a/gone.js b/gone.js',
    '--- a/gone.js',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    'diff --git a/b.js b/b.js',
    '--- a/b.js',
    '+++ b/b.js',
    '@@ -4,2 +3,0 @@',
  ].join('\n');
  const lines = addedLines(diff);
  assert.deepEqual([...(lines.get('src/a.js') ?? [])], [1, 6, 7]);
  assert.equal(lines.has('gone.js'), false);
  assert.deepEqual([...(lines.get('b.js') ?? [])], []);
});

// ---------------------------------------------------------------------------
// threads

/**
 * A repository with this policy on main, and a state root.
 * @param policy The policy.
 * @returns The repository and state root.
 */
function setupRepository(policy: unknown = POSTING): { repo: GitRepository; state: string } {
  return { repo: gitRepository(policy), state: stateRoot() };
}

/**
 * Writes a reply to a file in a new temporary directory.
 * @param text The reply.
 * @returns The file.
 */
function replyFile(text: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'reply-'));
  const file = path.join(directory, 'reply.md');
  writeFileSync(file, text);
  return file;
}

// Reading the recorded pull request's threads takes these responses, in order.
const listing = (): Record<string, unknown[]> => {
  const r = graphqlRecordings();
  return {
    PullRequestThreads: [r.threadsPage1, r.threadsPage2],
    ThreadComments: [r.threadComments],
  };
};

describe('threads', () => {
  test('threads list prints the unresolved threads, with their comments', () => {
    const { repo, state } = setupRepository({ version: 1 });
    const { gh } = recordedGh(listing());
    const r = run(repo, state, ['threads', 'list'], counted(githubAdapter({ gh })));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.json.map((t: { id: string }) => t.id),
      ['PRRT_kwDOAAABc1', 'PRRT_kwDOAAABc3']
    );
    for (const t of r.json)
      assert.deepEqual(
        Object.keys(t).toSorted((a, b) => a.localeCompare(b, 'en')),
        ['author', 'comments', 'id', 'line', 'outdated', 'path', 'resolved', 'url']
      );
    assert.equal(r.json[0].comments.length, 2);
  });

  test('threads reply sends the text from --body-file, or from stdin with -', () => {
    const { repo, state } = setupRepository();
    const file = replyFile('Fixed in the next commit.\n');
    const fromFile = recordedGh({ ...listing(), ReplyToThread: [graphqlRecordings().reply] });
    const r = run(
      repo,
      state,
      [
        'threads',
        'reply',
        '--thread',
        'PRRT_kwDOAAABc1',
        '--body-file',
        file,
        '--expect-comments',
        '2',
      ],
      counted(githubAdapter({ gh: fromFile.gh }))
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, { replied: true, thread: 'PRRT_kwDOAAABc1', actor: AGENT });
    assert.deepEqual(mutations(fromFile.calls)[0]?.variables, {
      threadId: 'PRRT_kwDOAAABc1',
      body: 'Fixed in the next commit.',
    });

    const fromStdin = recordedGh({ ReplyToThread: [graphqlRecordings().reply] });
    const s = run(
      repo,
      state,
      ['threads', 'reply', '--thread', 'PRRT_kwDOAAABc1', '--body-file', '-'],
      { ...counted(githubAdapter({ gh: fromStdin.gh })), stdin: () => 'From stdin.' }
    );
    assert.equal(s.status, 0, s.stderr);
    assert.equal(mutations(fromStdin.calls)[0]?.variables.body, 'From stdin.');
  });

  test('threads resolve resolves the thread', () => {
    const { repo, state } = setupRepository();
    const { gh, calls } = recordedGh({
      ...listing(),
      ResolveThread: [graphqlRecordings().resolve],
    });
    const r = run(
      repo,
      state,
      ['threads', 'resolve', '--thread', 'PRRT_kwDOAAABc1', '--expect-comments', '2'],
      counted(githubAdapter({ gh }))
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, { resolved: true, thread: 'PRRT_kwDOAAABc1', actor: AGENT });
    assert.equal(mutations(calls).length, 1);
  });

  test('reply and resolve refuse when actions.post is off, and nothing reaches the host', () => {
    // No policy file: the default policy, which leaves posting off.
    const { repo, state } = setupRepository(null);
    const file = replyFile('text');
    for (const command of [
      ['threads', 'reply', '--thread', 'T1', '--body-file', file],
      ['threads', 'resolve', '--thread', 'T1'],
    ]) {
      const { gh, calls } = recordedGh({});
      const host = counted(githubAdapter({ gh }));
      const r = run(repo, state, command, host);
      assert.equal(r.status, 1, command.join(' '));
      assert.equal(r.json.error.reasons[0].code, 'post-disabled');
      assert.match(
        r.json.error.reasons[0].message,
        /the default policy, as there is no ptal\.json at main/
      );
      assert.equal(host.chosen(), 0);
      assert.equal(calls.length, 0);
    }
  });

  test('a thread that moved on since it was read is not answered', () => {
    const { repo, state } = setupRepository();
    for (const command of [
      ['threads', 'reply', '--thread', 'PRRT_kwDOAAABc1', '--body-file', '-'],
      ['threads', 'resolve', '--thread', 'PRRT_kwDOAAABc1'],
    ]) {
      const { gh, calls } = recordedGh(listing());
      const r = run(repo, state, [...command, '--expect-comments', '1'], {
        ...counted(githubAdapter({ gh })),
        stdin: () => 'text',
      });
      assert.equal(r.status, 1, command.join(' '));
      assert.equal(r.json.error.reasons[0].code, 'thread-moved');
      assert.match(r.json.error.reasons[0].message, /now has 2 comments, not 1/);
      assert.equal(mutations(calls).length, 0);
    }
  });

  test('a thread that is not on the change is refused', () => {
    const { repo, state } = setupRepository();
    const { gh, calls } = recordedGh(listing());
    const r = run(
      repo,
      state,
      ['threads', 'resolve', '--thread', 'PRRT_gone', '--expect-comments', '1'],
      counted(githubAdapter({ gh }))
    );
    assert.equal(r.status, 1);
    assert.equal(r.json.error.reasons[0].code, 'unknown-thread');
    assert.equal(mutations(calls).length, 0);
  });

  test('usage errors: a bad --expect-comments, an empty reply, a missing thread', () => {
    const { repo, state } = setupRepository();
    const host = counted(githubAdapter({ gh: recordedGh({}).gh }));
    const bad = run(
      repo,
      state,
      ['threads', 'resolve', '--thread', 'T1', '--expect-comments', 'two'],
      host
    );
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--expect-comments takes the number of comments/);
    const empty = run(repo, state, ['threads', 'reply', '--thread', 'T1', '--body-file', '-'], {
      ...host,
      stdin: () => '  \n',
    });
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /the reply is empty/);
    const missing = run(repo, state, ['threads', 'resolve'], host);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--thread is required/);
    assert.equal(host.chosen(), 0);
  });
});
