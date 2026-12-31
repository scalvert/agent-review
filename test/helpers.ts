// Shared fixtures: a git repository with a policy, and a state root.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitAdapter } from '../src/adapters/git.ts';
import { main } from '../src/cli/run.ts';

const DEFAULT_POLICY = { version: 1 };

/**
 * The command line's source, for the tests that run it as a process. They run
 * it, not the build in dist/, so they check the code as it is now without a
 * build first. `npm run test:package` checks the built bin as npm installs it.
 */
export const CLI = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));

/**
 * Node options that run a TypeScript file by stripping its types. The flag is
 * the default from Node 22.18 on; --no-warnings keeps stderr to the program's
 * own output, which the tests parse.
 */
export const STRIP_TYPES = ['--experimental-strip-types', '--no-warnings'];

/**
 * One command's exit status and what it printed.
 */
export interface CliRun {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs the command line in process, with its own environment and standard
 * input. Each start of a process that strips types costs tens of milliseconds,
 * and a flow test runs dozens of commands, so the tests that check what a
 * command does call main() instead. `test/cli-bin.test.ts` runs it as a process.
 * @param argv The command and its options.
 * @param options The environment and standard input.
 * @param options.environment The whole environment the command sees: by default this
 * process's, without the developer's own PTAL_ACTOR or AGENT_REVIEW_ACTOR.
 * @param options.input Standard input; empty unless given.
 * @returns The exit status and what the command wrote to stdout and stderr.
 */
export function runCli(
  argv: string[],
  {
    environment = hermeticEnvironment(),
    input = '',
  }: { environment?: NodeJS.ProcessEnv; input?: string | undefined } = {}
): CliRun {
  let stdout = '';
  let stderr = '';
  const status = main(argv, {
    env: environment,
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    stdin: () => input,
  });
  return { status, stdout, stderr };
}

/**
 * This process's environment without the developer's own actor, so that a
 * PTAL_ACTOR or AGENT_REVIEW_ACTOR set in their shell cannot change a test.
 * @returns A copy of the environment.
 */
export function hermeticEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.PTAL_ACTOR;
  delete environment.AGENT_REVIEW_ACTOR;
  return environment;
}

/**
 * A git repository, helpers to change it, and the feature head.
 */
export interface GitRepository {
  dir: string;
  git: (...gitArguments: string[]) => string;
  write: (file: string, text: string) => void;
  commit: (message: string) => string;
  head: string;
  adapter: ReturnType<typeof gitAdapter>;
}

/**
 * Runs git in `directory` as a fixed test author, with signing off.
 * @param directory The repository.
 * @returns A function that runs git there and returns its trimmed output.
 */
function gitIn(directory: string): (...gitArguments: string[]) => string {
  return (...gitArguments) =>
    execFileSync(
      'git',
      [
        '-C',
        directory,
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...gitArguments,
      ],
      { encoding: 'utf8' }
    ).trim();
}

/**
 * Built repositories, one per policy and policy file name, that `gitRepo` copies. Building one
 * takes about a dozen git processes, and many tests build several, so building
 * each anew made the suite slow enough to time out on CI runners.
 */
const templates = new Map<string, { dir: string; head: string }>();

/**
 * Builds the repository for `policy` once and returns it.
 * @param policy The policy to commit, or null for none.
 * @param policyFile The policy file's name.
 * @returns The template's directory and its feature head.
 */
function template(policy: unknown, policyFile: string): { dir: string; head: string } {
  const key = `${policyFile}:${JSON.stringify(policy)}`;
  const cached = templates.get(key);
  if (cached) return cached;
  const directory = mkdtempSync(path.join(tmpdir(), 'wf-template-'));
  const git = gitIn(directory);
  git('init', '-q', '-b', 'main');
  const write = (file: string, text: string): void => {
    mkdirSync(path.join(directory, file, '..'), { recursive: true });
    writeFileSync(path.join(directory, file), text);
  };
  if (policy) write(policyFile, `${JSON.stringify(policy, null, 2)}\n`);
  write('src/a.js', '1\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feature');
  write('src/a.js', '2\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  const built = { dir: directory, head: git('rev-parse', 'HEAD') };
  templates.set(key, built);
  return built;
}

/**
 * A git repository with a policy on main and one commit on a feature branch.
 * Each call gets its own copy, so a test can change it freely.
 * @param policy The policy to commit, or null for none.
 * @param directory Where to create it: a new temporary directory unless given.
 * @param policyFile The policy file's name: ptal.json, or the legacy agent-review.json.
 * @returns The repository, helpers to change it, and the feature head.
 */
export function gitRepository(
  policy: unknown = DEFAULT_POLICY,
  directory?: string,
  policyFile = 'ptal.json'
): GitRepository {
  return copyGitRepository(template(policy, policyFile), directory);
}

/**
 * Each test can change its copy without rebuilding the same commits.
 * @param built The prepared repository and its head.
 * @param directory Where to copy it, by default a fresh temporary directory.
 * @returns The copy with its own git adapter and helpers.
 */
export function copyGitRepository(
  built: Pick<GitRepository, 'dir' | 'head'>,
  directory: string = mkdtempSync(path.join(tmpdir(), 'wf-repo-'))
): GitRepository {
  cpSync(built.dir, directory, { recursive: true });
  const git = gitIn(directory);
  const write = (file: string, text: string): void => {
    mkdirSync(path.join(directory, file, '..'), { recursive: true });
    writeFileSync(path.join(directory, file), text);
  };
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { dir: directory, git, write, commit, head: built.head, adapter: gitAdapter(directory) };
}

export const stateRoot = (): string => mkdtempSync(path.join(tmpdir(), 'wf-state-'));

export const finding = (n: number, extra: Record<string, unknown> = {}) => ({
  title: `finding ${n}`,
  file: `src/f${n}.js`,
  line: n,
  precondition: 'p',
  scenario: 's',
  evidence: 'e',
  ...extra,
});
