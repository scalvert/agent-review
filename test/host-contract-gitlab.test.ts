// The host contract, run against the GitLab adapter with recorded
// responses, and proof that it fails for GitLab when a field goes missing.
import { describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { gitlabAdapter } from '../src/adapters/gitlab.ts';
import type { HostAdapter, ReviewDraft } from '../src/adapters/host.ts';
import { CONTRACT, type ContractSetup, type Recorded, hostContract } from './host-contract.ts';
import { afterReview, gitlabRecordings, isPublished, recordedGlab } from './gitlab-recorded.ts';

const HEAD = 'c'.repeat(40);
const THREAD = '6a9c1750b37d513a43987b574953fceb50b03ce7';

/**
 * A GitLab adapter that replays recordings, counting the writes it sends.
 * @param responses The responses, by "METHOD path".
 * @returns The adapter and its write count.
 */
function recorded(responses: Record<string, unknown> = gitlabRecordings()): Recorded {
  const { glab, calls } = recordedGlab(responses);
  return {
    adapter: gitlabAdapter({ glab, now: () => '2026-12-26T00:00:00Z' }),
    writes: () => calls.filter((c) => isPublished(c)).length,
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

const gitlab: ContractSetup = {
  kind: 'gitlab',
  change: { repo: 'acme/widgets', key: '9' },
  states: {
    open: { repo: 'acme/widgets', key: '9' },
    merged: { repo: 'acme/widgets', key: '1' },
    closed: { repo: 'acme/widgets', key: '2' },
  },
  facts: () => recorded(),
  threads: () => ({
    ...recorded(),
    unresolved: [THREAD, '0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e'],
    resolved: ['3c5f2a9e18b4d7c6a0f1e2d3c4b5a69788796a5b'],
  }),
  reply: () => ({ ...recorded(), threadId: THREAD }),
  resolve: () => ({ ...recorded(), threadId: THREAD }),
  submit: () => ({ ...recorded(afterReview()), review: review() }),
  staleSubmit: () => ({ ...recorded(), review: { ...review(), commitId: 'd'.repeat(40) } }),
  failing() {
    const down = new Error('glab: error connecting to gitlab.com');
    const keys = Object.keys(gitlabRecordings());
    return recorded(Object.fromEntries(keys.map((key) => [key, down])));
  },
};

hostContract(gitlab);

/**
 * The GitLab setup with every adapter's results changed by a wrapper.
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
    ...gitlab,
    facts: wrapped(gitlab.facts),
    threads: wrapped(gitlab.threads),
    reply: wrapped(gitlab.reply),
    resolve: wrapped(gitlab.resolve),
    submit: wrapped(gitlab.submit),
    staleSubmit: wrapped(gitlab.staleSubmit),
    failing: wrapped(gitlab.failing),
  };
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

describe('the contract fails for GitLab when a field goes missing', () => {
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

  test('a thread without outdated', () => {
    const setup = broken((adapter) => ({
      ...adapter,
      listThreads: (change) =>
        adapter.listThreads(change).map((t) => {
          const copy: Partial<typeof t> = { ...t };
          delete copy.outdated;
          return copy as typeof t;
        }),
    }));
    assert.match(
      failure('listThreads lists every thread, marking the resolved ones', setup),
      /outdated is missing/
    );
  });
});
