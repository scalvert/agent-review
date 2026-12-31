// The command line's output and exit codes, pinned so that a change to how
// arguments are parsed cannot change what people and agents see. Help and
// usage errors run the source bin as a process through bintastic. The command
// flows call main() in process: they run dozens of commands, and each start of
// a process that strips types costs tens of milliseconds. main() writes the
// same output either way. `npm run test:package` runs the built bin under both
// of its names, as npm installs it.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBintastic, type BintasticProject } from 'bintastic';
import { localFacts, openReview } from '../src/index.ts';
import { npmDependencyChanges } from '../src/adapters/npm.ts';
import { CLI, STRIP_TYPES, finding, gitRepository, runCli } from './helpers.ts';

const { setupProject, teardownProject, runBin } = createBintastic({ binPath: CLI });

const K = ['--repo', 'acme/widgets', '--key', '7'];
const MODEL_A = 'anthropic/opus';
const MODEL_B = 'openai/gpt-5.5';
const DEFAULT_POLICY = { version: 1 };

// This test's project, and the repository and state root its commands use.
const current = {} as {
  project: BintasticProject;
  repo: ReturnType<typeof gitRepository>;
  state: string;
};

beforeEach(async () => {
  current.project = await setupProject();
  current.state = path.join(current.project.baseDir, 'state');
});

afterEach(() => {
  teardownProject();
});

/**
 * Creates the test's git repository under its project.
 * @param policy The policy to commit.
 * @param name The repository's directory under the project.
 * @returns The repository.
 */
function useRepository(
  policy: unknown = DEFAULT_POLICY,
  name = 'repo'
): ReturnType<typeof gitRepository> {
  current.repo = gitRepository(policy, path.join(current.project.baseDir, name));
  return current.repo;
}

/**
 * Output with what changes from run to run replaced: the temporary directory,
 * commit and lease IDs, digests and times. Color codes are stripped.
 * @param text The output.
 * @returns The output, the same on every run and every machine.
 */
function normalizeOutput(text: string): string {
  const directories = new Set([realpathSync(current.project.baseDir), current.project.baseDir]);
  let out = text;
  for (const directory of directories) out = out.split(directory).join('<tmp>');
  return (
    out
      // eslint-disable-next-line no-control-regex
      .replaceAll(/\u{1B}\[[0-9;]*m/gu, '')
      .replaceAll(/\b[0-9a-f]{64}\b/g, '<digest>')
      .replaceAll(/\b[0-9a-f]{40}\b/g, '<sha>')
      .replaceAll(/\b[0-9a-f]{12}\b/g, '<id>')
      .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
  );
}

interface Ran {
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
}

// The actor (null for none), and standard input.
interface RunOptions {
  actor?: string | null;
  input?: string;
}

/**
 * Runs the bin with exactly these arguments, without the developer's own
 * PTAL_ACTOR or AGENT_REVIEW_ACTOR.
 * @param cliArguments The arguments.
 * @returns The exit code and normalized output.
 */
async function bin(cliArguments: string[]): Promise<Ran> {
  const r = await runBin(...cliArguments, {
    nodeOptions: STRIP_TYPES,
    env: { PTAL_ACTOR: undefined, AGENT_REVIEW_ACTOR: undefined },
  });
  return {
    exitCode: r.exitCode,
    stdout: normalizeOutput(String(r.stdout)),
    stderr: normalizeOutput(String(r.stderr)),
  };
}

/**
 * In-process output as the bintastic runs give it. bintastic's runner, execa,
 * drops a final newline, and the snapshots are taken without one.
 * @param text The output.
 * @returns The normalized output, without its final newline.
 */
function asBintasticPrints(text: string): string {
  return normalizeOutput(text.replace(/\n$/, ''));
}

/**
 * Runs a command in process against the test's repository and state root,
 * without the developer's own PTAL_ACTOR or AGENT_REVIEW_ACTOR.
 * @param cliArguments The command and its options.
 * @param options The actor and standard input.
 * @returns The exit code and normalized output.
 */
async function run(cliArguments: string[], options: RunOptions = {}): Promise<Ran> {
  const { actor = 'agent:test', input } = options;
  const r = runCli(
    [
      ...cliArguments,
      '--state',
      current.state,
      '--cwd',
      current.repo.dir,
      ...(actor ? ['--actor', actor] : []),
    ],
    { input }
  );
  return {
    exitCode: r.status,
    stdout: asBintasticPrints(r.stdout),
    stderr: asBintasticPrints(r.stderr),
  };
}

/**
 * Runs a command that must succeed, and returns what it printed.
 * @param cliArguments The command and its options.
 * @param options The actor and standard input.
 * @returns The normalized standard output.
 */
async function ok(cliArguments: string[], options: RunOptions = {}): Promise<string> {
  const r = await run(cliArguments, options);
  expect(r.exitCode, `${cliArguments.join(' ')}\n${r.stderr}`).toBe(0);
  expect(r.stderr).toBe('');
  return r.stdout;
}

/**
 * The message a usage error gives for an option whose value looks like an
 * option.
 * @param command The command.
 * @param option The option.
 * @returns The message.
 */
function ambiguous(command: string, option: string): string {
  return [
    `ptal ${command}: Option '${option}' argument is ambiguous.`,
    `Did you forget to specify the option argument for '${option}'?`,
    `To specify an option argument starting with a dash use '${option}=-XYZ'.`,
  ].join('\n');
}

const runSlot = (slot: string, model: string, findings: unknown[] = []): Promise<string> =>
  ok(
    [
      'review',
      'run',
      ...K,
      '--slot',
      slot,
      '--status',
      'ok',
      '--model',
      model,
      '--findings',
      '-',
      '--head',
      'feature',
    ],
    { input: JSON.stringify(findings) }
  );

const decide = (kind: string, label: string): Promise<string> =>
  ok([
    'review',
    'decide',
    ...K,
    '--candidate',
    '1',
    '--kind',
    kind,
    '--label',
    label,
    '--probability',
    '0.9',
    '--rationale',
    'r',
    '--verifier-model',
    MODEL_B,
    '--head',
    'feature',
  ]);

describe('help and usage', () => {
  test('--help prints every command on stdout and exits 0', async () => {
    const r = await bin(['--help']);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toMatchSnapshot();
    for (const same of [[], ['-h'], ['help']]) {
      expect(await bin(same), same.join(' ')).toEqual({
        exitCode: 0,
        stdout: r.stdout,
        stderr: '',
      });
    }
  });

  test('--version is not an option: it is a usage error, with the usage on stderr', async () => {
    const usage = await bin(['--help']);
    expect(await bin(['--version'])).toEqual({ exitCode: 2, stdout: '', stderr: usage.stdout });
  });

  test("a command's --help names its options", async () => {
    expect(await bin(['review', 'start', '--help'])).toEqual({
      exitCode: 0,
      stdout: [
        'ptal review start: Start a review round bound to the head, merge base and trusted policy, or confirm the current one.',
        'Options: --target --head --lenses --depth --user-depth --past-cap',
      ].join('\n'),
      stderr: '',
    });
    expect(await bin(['review', 'advance', '-h'])).toEqual({
      exitCode: 0,
      stdout: [
        'ptal review advance: Move from reviewing to verifying, once the panel is complete.',
        'Options: (none)',
      ].join('\n'),
      stderr: '',
    });
  });

  test('review post and the threads commands name their options', async () => {
    expect(await bin(['review', 'post', '--help'])).toEqual({
      exitCode: 0,
      stdout: [
        "ptal review post: Post the report to the host once, as one comment-only review with a comment on each finding's line. Needs actions.post in the trusted policy.",
        'Options: --target',
      ].join('\n'),
      stderr: '',
    });
    expect(await bin(['threads', 'list', '--help'])).toEqual({
      exitCode: 0,
      stdout: [
        'ptal threads list: The unresolved review threads on the pull request or merge request --key.',
        'Options: --target',
      ].join('\n'),
      stderr: '',
    });
    expect(await bin(['threads', 'reply', '--help'])).toEqual({
      exitCode: 0,
      stdout: [
        'ptal threads reply: Reply to a review thread with the text in --body-file, or - for stdin. Needs actions.post in the trusted policy.',
        'Options: --thread --body-file --expect-comments --target',
      ].join('\n'),
      stderr: '',
    });
    expect(await bin(['threads', 'resolve', '-h'])).toEqual({
      exitCode: 0,
      stdout: [
        'ptal threads resolve: Resolve a review thread. Needs actions.post in the trusted policy.',
        'Options: --thread --expect-comments --target',
      ].join('\n'),
      stderr: '',
    });
  });

  test('an unknown command, or a group without its command, is a usage error', async () => {
    const usage = await bin(['--help']);
    for (const cliArguments of [['nonsense'], ['review'], ['review', 'bogus'], ['--json']]) {
      expect(await bin(cliArguments), cliArguments.join(' ')).toEqual({
        exitCode: 2,
        stdout: '',
        stderr: usage.stdout,
      });
    }
  });
});

describe('usage errors exit 2 with the reason on stderr', () => {
  beforeEach(() => {
    useRepository();
  });

  test('a missing actor', async () => {
    expect(await run(['review', 'start', ...K], { actor: null })).toEqual({
      exitCode: 2,
      stdout: '',
      stderr:
        'ptal review start: --actor is required: human:<name> or agent:<runtime> (or set PTAL_ACTOR)',
    });
  });

  test('a missing required option', async () => {
    expect(await run(['review', 'run', ...K, '--status', 'ok'])).toEqual({
      exitCode: 2,
      stdout: '',
      stderr: 'ptal review run: --slot is required',
    });
  });

  test('an internal key where a number belongs', async () => {
    expect(await run(['review', 'merge', ...K, '--into', 'F1', '--duplicates', '2'])).toEqual({
      exitCode: 2,
      stdout: '',
      stderr: 'ptal review merge: --into takes a number as the harness shows it, such as 2, not F1',
    });
  });

  test('--json with --text', async () => {
    expect(await run(['review', 'next', ...K, '--json', '--text'], { actor: null })).toEqual({
      exitCode: 2,
      stdout: '',
      stderr: 'ptal review next: use --json or --text, not both',
    });
  });

  test('an unknown option, a missing value or a stray argument names the command', async () => {
    const start = ['review', 'start', ...K];
    const cases: [string[], string][] = [
      [[...start, '--bogus'], "ptal review start: Unknown option '--bogus'"],
      [[...start, '--lenses'], "ptal review start: Option '--lenses <value>' argument missing"],
      [
        [...start, 'stray'],
        "ptal review start: Unexpected argument 'stray'. This command does not take positional arguments",
      ],
      [[...start, '--reason', 'x'], "ptal review start: Unknown option '--reason'"],
      [['review', 'run', ...K, '--reason', '--json'], ambiguous('review run', '--reason')],
      [['gc', '--idle-days', '-1'], ambiguous('gc', '--idle-days')],
      [['gc', '--idle-days=-1'], 'ptal gc: --idle-days takes a whole number of days, got "-1"'],
    ];
    for (const [cliArguments, stderr] of cases) {
      expect(await bin(cliArguments), cliArguments.join(' ')).toEqual({
        exitCode: 2,
        stdout: '',
        stderr,
      });
    }
  });
});

describe('each command', () => {
  beforeEach(() => {
    useRepository();
  });

  test('the review flow, from start to a disposed finding', async () => {
    const start = ['review', 'start', ...K, '--target', 'main', '--head', 'feature'];
    expect(await ok([...start, '--lenses', 'security'])).toMatchSnapshot('review start');
    expect(await runSlot('correctness', MODEL_A, [finding(1), finding(2)])).toMatchSnapshot(
      'review run'
    );
    await runSlot('security', MODEL_B);
    expect(await ok(['review', 'advance', ...K])).toMatchSnapshot('review advance');
    expect(await ok(['review', 'merge', ...K, '--into', '1', '--duplicates', '2'])).toMatchSnapshot(
      'review merge'
    );
    expect(await decide('finding-verification', 'confirmed')).toMatchSnapshot('review decide');
    await decide('finding-severity', 'should-fix');
    await decide('finding-origin', 'introduced');
    await decide('finding-triage', 'needs-judgment');
    const classify = [
      'review',
      'classify',
      ...K,
      '--category',
      'feature',
      '--probability',
      '0.95',
      '--classifier-model',
      MODEL_B,
      '--rationale',
      'a new endpoint',
      '--head',
      'feature',
    ];
    expect(await ok(classify)).toMatchSnapshot('review classify');
    expect(await ok(['review', 'report', ...K])).toMatchSnapshot('review report');
    const link = [
      'review',
      'link',
      ...K,
      '--finding',
      '1',
      '--thread',
      'PRRT_1',
      '--url',
      'https://github.com/acme/widgets/pull/7#discussion_r1',
    ];
    expect(await ok(link)).toMatchSnapshot('review link');
    expect(await ok(['inbox'], { actor: null })).toMatchSnapshot('inbox');
    expect(await ok(['inbox', '--text'], { actor: null })).toMatchSnapshot('inbox --text');
    const dispose = ['review', 'dispose', ...K, '--finding', '1', '--as', 'accepted'];
    expect(
      await ok([...dispose, '--note-file', '-'], {
        actor: 'human:steve',
        input: 'fix in a follow-up\n',
      })
    ).toMatchSnapshot('review dispose');
    expect(await ok(['review', 'next', ...K], { actor: null })).toMatchSnapshot('review next');
    expect(await ok(['review', 'next', ...K, '--text'], { actor: null })).toMatchSnapshot(
      'review next --text'
    );
    expect(await ok(['review', 'status', ...K], { actor: null })).toMatchSnapshot('review status');
  });

  test('a person accepts a gap and resolves an escalation', async () => {
    useRepository({ version: 1, escalation: { paths: ['src/**'] } }, 'escalated');
    await ok(['review', 'start', ...K, '--head', 'feature', '--lenses', 'tests']);
    await runSlot('correctness', MODEL_A);
    const failed = ['--status', 'failed', '--reason', 'timed out', '--head', 'feature'];
    await ok(['review', 'run', ...K, '--slot', 'tests', ...failed]);
    const person = { actor: 'human:steve' };
    const gap = ['review', 'accept-gap', ...K, '--slot', 'tests', '--reason', 'covered elsewhere'];
    expect(await ok(gap, person)).toMatchSnapshot('review accept-gap');
    const resolve = ['review', 'resolve', ...K, '--escalation', 'E1', '--decision', 'approve'];
    expect(await ok([...resolve, '--reason', 'src change reviewed'], person)).toMatchSnapshot(
      'review resolve'
    );
  });

  test('eligibility check and merge dry-run, from a facts file', async () => {
    const policy: unknown = JSON.parse(
      readFileSync(new URL('../examples/dependabot-patch.json', import.meta.url), 'utf8')
    );
    const repository = useRepository(policy, 'deps');
    repository.git('checkout', '-q', 'main');
    const lock = (version: string): void => {
      repository.write(
        'package.json',
        JSON.stringify({ name: 'w', dependencies: { lodash: `^${version}` } })
      );
      repository.write(
        'package-lock.json',
        JSON.stringify({
          lockfileVersion: 3,
          packages: { '': {}, 'node_modules/lodash': { version } },
        })
      );
    };
    lock('4.17.20');
    repository.commit('deps');
    repository.git('checkout', '-q', '-b', 'dependabot/npm/lodash');
    lock('4.17.21');
    const head = repository.commit('bump lodash');
    const at = ['--head', head];
    await ok(['review', 'start', ...K, '--target', 'main', ...at]);
    await ok([
      'review',
      'run',
      ...K,
      '--slot',
      'correctness',
      '--status',
      'ok',
      '--model',
      MODEL_A,
      ...at,
    ]);
    await ok([
      'review',
      'run',
      ...K,
      '--slot',
      'security',
      '--status',
      'ok',
      '--model',
      MODEL_B,
      ...at,
    ]);
    await ok(['review', 'advance', ...K]);
    await ok([
      'review',
      'classify',
      ...K,
      '--category',
      'deps-patch',
      '--probability',
      '0.95',
      '--classifier-model',
      MODEL_B,
      '--rationale',
      'lockfile-only patch bump',
      ...at,
    ]);
    await ok(['review', 'report', ...K]);

    const round = openReview(current.state, { repo: 'acme/widgets', key: '7' }).read().rounds[1];
    if (round === undefined) throw new Error('round 1 is missing');
    const local = localFacts({ git: repository.adapter, round, targetRef: 'main', head });
    const bot = 'dependabot[bot]';
    const factsFile = path.join(current.project.baseDir, 'facts.json');
    writeFileSync(
      factsFile,
      JSON.stringify({
        observedAt: '2026-10-20T00:00:00.000Z',
        ...local,
        changedPaths: ['package.json', 'package-lock.json'],
        author: { login: bot, type: 'Bot' },
        commits: [
          { sha: head, verified: true, reason: 'valid', author: bot, committer: 'web-flow' },
        ],
        commitsComplete: true,
        checks: {
          required: ['test'],
          runs: [{ name: 'test', headSha: head, status: 'completed', conclusion: 'success' }],
        },
        approvals: { count: 0, required: 0 },
        branchProtection: { known: true, satisfied: true },
        dependencyChanges: npmDependencyChanges(repository.adapter, local.mergeBase, head),
      })
    );
    const facts = ['--facts', factsFile];
    const none = { actor: null };
    expect(await ok(['eligibility', 'check', ...K, ...facts], none)).toMatchSnapshot(
      'eligibility check'
    );
    expect(await ok(['eligibility', 'check', ...K, ...facts, '--text'], none)).toMatchSnapshot(
      'eligibility check --text'
    );
    expect(await ok(['merge', 'dry-run', ...K, ...facts], none)).toMatchSnapshot('merge dry-run');
  });

  test('review workdir, workdirs and gc', async () => {
    await ok(['review', 'start', ...K, '--head', 'feature']);
    expect(await ok(['review', 'workdir', ...K])).toMatchSnapshot('review workdir');
    expect(await ok(['review', 'workdir', ...K, '--text'])).toMatchSnapshot(
      'review workdir --text'
    );
    const offline = ['--offline', '--idle-days', '0'];
    const none = { actor: null };
    expect(await ok(['workdirs', ...offline], none)).toMatchSnapshot('workdirs');
    expect(await ok(['workdirs', ...offline, '--text'], none)).toMatchSnapshot('workdirs --text');
    expect(await ok(['gc', ...offline], none)).toMatchSnapshot('gc');
    expect(await ok(['gc', ...offline, '--apply'])).toMatchSnapshot('gc --apply');
  });

  test('policy check, of a file and of the trusted policy', async () => {
    const file = path.join(current.project.baseDir, 'policy.json');
    writeFileSync(file, JSON.stringify({ version: 1, review: { minReviewers: 2 } }));
    const none = { actor: null };
    expect(await ok(['policy', 'check', '--file', file], none)).toMatchSnapshot(
      'policy check --file'
    );
    expect(
      await ok(['policy', 'check', '--target', 'main', '--head', 'feature'], none)
    ).toMatchSnapshot('policy check');
  });
});

describe('a refused step exits 1 with its reason', () => {
  beforeEach(async () => {
    useRepository();
    await ok(['review', 'start', ...K, '--head', 'feature']);
  });

  test('as JSON on stderr', async () => {
    const r = await run(['review', 'advance', ...K]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe('');
    expect(JSON.parse(r.stderr)).toMatchSnapshot();
  });

  test('as text with --text', async () => {
    const r = await run(['review', 'advance', ...K, '--text']);
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatchSnapshot();
  });
});
