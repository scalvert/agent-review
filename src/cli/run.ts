// ptal: the review harness on the command line. People and agents run the
// same commands. Output is JSON, unless stdout is a terminal or --text is
// given; --json forces JSON. The package also installs it as agent-review,
// its name before the rename, for one release.
//
// Older names still work, each with one warning on stderr: the policy file
// agent-review.json, AGENT_REVIEW_ACTOR and AGENT_REVIEWS_STATE_DIR.
//
// This module has no side effects, so a consumer can bundle it and call
// main() itself. The bin is main.ts. A refused step prints
// {"error": {code, message, reasons}} on stderr and exits 1; a usage error
// exits 2.
//
// Commander parses the command line. The usage text, each command's help
// and every usage error keep the wording they had before commander, so what
// people and agents see does not change.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { Command, CommanderError, type Option, type ParseOptionsResult } from 'commander';
import { gitAdapter, repositoryWorkState, type LocalGit } from '../adapters/git.ts';
import { errorCode } from '../core/store/errors.ts';
import type {
  Eligibility,
  EligibilityFacts,
  GcPlan,
  InboxItem,
  LocalFacts,
  Mutation,
  Next,
  Review,
  ReviewId,
  ReviewState,
  Workdir,
} from '../index.ts';
import {
  inbox,
  listReviews,
  next,
  openReview,
  parsePolicy,
  publicState,
  trustedPolicy,
} from '../index.ts';
import { migratePolicyFile } from './migrate.ts';
import {
  renderEligibility,
  renderError,
  renderGc,
  renderInbox,
  renderNext,
  renderWorkdirs,
  type GcOutput,
  type Refusal,
} from './render.ts';
import { cliStateRoot } from './state-root.ts';

// The state root the command line uses, for consumers that read the same
// reviews.
export { cliStateRoot } from './state-root.ts';

import { githubAdapter } from '../adapters/github.ts';
import type { HostAdapter } from '../adapters/host.ts';
import { chooseHost, hostAdapterFor } from './host.ts';
import {
  checkPostAllowed,
  checkThread,
  openThreads,
  postReview,
  renderPost,
  renderThreads,
  type PostResult,
} from './post.ts';
import type { Thread } from '../adapters/host.ts';
import { npmDependencyChanges } from '../adapters/npm.ts';
import {
  activeRound,
  applyGc,
  dryRunExecutor,
  evaluateEligibility,
  importLegacyV1,
  legacyV1Path,
  localFacts,
  planGc,
  prepareMerge,
  releaseWorkdir,
  workdir,
  DEFAULT_IDLE_DAYS,
  DEFAULT_LEASE_MS,
} from '../index.ts';

class UsageError extends Error {}

/**
 * Every option a command can take, as commander parsed it: a string for an
 * option with a value, true for a flag. An option not given is absent.
 */
interface Options {
  repo?: string;
  key?: string;
  actor?: string;
  state?: string;
  cwd?: string;
  'op-id'?: string;
  json?: boolean;
  text?: boolean;
  help?: boolean;
  target?: string;
  head?: string;
  lenses?: string;
  depth?: string;
  'user-depth'?: string;
  'past-cap'?: boolean;
  slot?: string;
  status?: string;
  model?: string;
  family?: string;
  findings?: string;
  reason?: string;
  runner?: string;
  into?: string;
  duplicates?: string;
  candidate?: string;
  kind?: string;
  label?: string;
  probability?: string;
  rationale?: string;
  'rationale-file'?: string;
  'verifier-model'?: string;
  'verifier-family'?: string;
  escalation?: string;
  decision?: string;
  finding?: string;
  as?: string;
  note?: string;
  'note-file'?: string;
  thread?: string;
  url?: string;
  category?: string;
  'classifier-model'?: string;
  'classifier-family'?: string;
  pr?: string;
  facts?: string;
  'recheck-facts'?: string;
  lease?: string;
  'lease-hours'?: string;
  pid?: string;
  release?: boolean;
  'idle-days'?: string;
  offline?: boolean;
  apply?: boolean;
  file?: string;
  'body-file'?: string;
  'expect-comments'?: string;
}

/**
 * The options that take a value.
 */
type ValueOption = {
  [K in keyof Options]-?: NonNullable<Options[K]> extends string ? K : never;
}[keyof Options];

/**
 * How an option is declared: whether it takes a value, and its short form.
 */
interface OptionDefinition {
  type: 'string' | 'boolean';
  short?: string;
}

/**
 * A command's options, by name.
 */
type OptionDefinitions = { [K in keyof Options]?: OptionDefinition };

/**
 * A failed command's own refusal, printed after its output.
 */
type Failure = Refusal & { code: string };

/**
 * What a command's run can ask for: the state root, git, the actor, the
 * review and eligibility facts.
 */
interface Helpers {
  root: () => string;
  git: () => LocalGit;
  head: (reference: string) => string;
  actor: () => string;
  target: (flag: string | undefined) => string;
  review: () => Review;
  facts: (file: string | undefined) => EligibilityFacts;
  host: (target: string) => HostAdapter;
  // Reads a file the caller named, or stdin for -.
  text: (path: string) => string;
  // The same, parsed as JSON.
  json: (path: string) => unknown;
  // Prints a warning on stderr, once per run.
  warn: (message: string) => void;
  // The same, for a policy warning.
  policyWarn: (warning: { message: string }) => void;
}

/**
 * One command: its summary, its options, and what it does.
 */
interface CommandSpec {
  summary: string;
  options: OptionDefinitions;
  readOnly?: boolean;
  noRef?: boolean;
  run: (o: Options, h: Helpers) => unknown;
  failure?: (out: unknown) => Failure | null;
}

/**
 * Where output goes: process.stdout, process.stderr, or a test's stand-in.
 */
interface Output {
  write: (text: string) => unknown;
  isTTY?: boolean | undefined;
}

/**
 * The environment and where output goes.
 */
export interface CliIo {
  env?: Record<string, string | undefined> | undefined;
  stdout?: Output | undefined;
  stderr?: Output | undefined;
  /**
   * Chooses the host adapter for a target branch, in place of the real
   * host. Tests pass one that replays recorded responses.
   */
  host?: ((target: string) => HostAdapter) | undefined;
  /**
   * Reads standard input, for a file named -. Tests pass their own.
   */
  stdin?: (() => string) | undefined;
}

// An error's message, for one that may not be an Error.
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const COMMON: OptionDefinitions = {
  repo: { type: 'string' },
  key: { type: 'string' },
  actor: { type: 'string' },
  state: { type: 'string' },
  cwd: { type: 'string' },
  'op-id': { type: 'string' },
  json: { type: 'boolean' },
  text: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

const COMMANDS: Record<string, CommandSpec> = {
  'review start': {
    summary:
      'Start a review round bound to the head, merge base and trusted policy, or confirm the current one.',
    options: {
      target: { type: 'string' },
      head: { type: 'string' },
      lenses: { type: 'string' },
      depth: { type: 'string' },
      'user-depth': { type: 'string' },
      'past-cap': { type: 'boolean' },
    },
    run: (o, h) =>
      h.review().start({
        git: h.git(),
        targetRef: h.target(o.target),
        head: o.head ?? 'HEAD',
        lenses: list(o.lenses),
        depth: o.depth ?? null,
        userDepth: o['user-depth'] ?? null,
        pastCap: o['past-cap'] === true,
        actor: h.actor(),
        opId: o['op-id'],
        warn: h.policyWarn,
      }),
  },
  'review run': {
    summary:
      "Record one reviewer slot's run: ok with findings, or failed or skipped with a reason.",
    options: {
      slot: { type: 'string' },
      status: { type: 'string' },
      model: { type: 'string' },
      family: { type: 'string' },
      findings: { type: 'string' },
      reason: { type: 'string' },
      runner: { type: 'string' },
      head: { type: 'string' },
    },
    run: (o, h) =>
      h.review().recordRun({
        slot: need(o, 'slot'),
        status: need(o, 'status'),
        model: o.model ?? null,
        family: o.family ?? null,
        findings: o.findings ? h.json(o.findings) : [],
        reason: o.reason ?? null,
        // Runs recorded from the command line are always attested.
        runner: { kind: 'attested', name: o.runner ?? 'cli' },
        head: h.head(need(o, 'head')),
        actor: h.actor(),
        opId: o['op-id'],
      }),
  },
  'review accept-gap': {
    summary: 'Let the panel go ahead without a slot that did not run. People only.',
    options: { slot: { type: 'string' }, reason: { type: 'string' } },
    run: (o, h) =>
      h.review().acceptGap({
        slot: need(o, 'slot'),
        reason: need(o, 'reason'),
        actor: h.actor(),
        opId: o['op-id'],
      }),
  },
  'review advance': {
    summary: 'Move from reviewing to verifying, once the panel is complete.',
    options: {},
    run: (o, h) => h.review().advance({ actor: h.actor(), opId: o['op-id'] }),
  },
  'review merge': {
    summary: 'Mark candidates as duplicates of a primary candidate, by candidate number.',
    options: { into: { type: 'string' }, duplicates: { type: 'string' } },
    run: (o, h) =>
      h.review().merge({
        into: number(o, 'into'),
        duplicates: numbers(o, 'duplicates'),
        actor: h.actor(),
        opId: o['op-id'],
      }),
  },
  'review decide': {
    summary:
      'Record a verification, severity, triage or origin decision on a candidate, by candidate number.',
    options: {
      candidate: { type: 'string' },
      kind: { type: 'string' },
      label: { type: 'string' },
      probability: { type: 'string' },
      rationale: { type: 'string' },
      'rationale-file': { type: 'string' },
      'verifier-model': { type: 'string' },
      'verifier-family': { type: 'string' },
      head: { type: 'string' },
    },
    run: (o, h) => {
      if (o.rationale != null && o['rationale-file'] != null)
        throw new UsageError('use --rationale or --rationale-file, not both');
      const p = Number(need(o, 'probability'));
      return h.review().decide({
        candidate: number(o, 'candidate'),
        kind: need(o, 'kind'),
        label: need(o, 'label'),
        probability: p,
        rationale:
          o['rationale-file'] == null ? (o.rationale ?? null) : h.text(o['rationale-file']).trim(),
        verifier: { model: need(o, 'verifier-model'), family: o['verifier-family'] ?? null },
        head: h.head(need(o, 'head')),
        actor: h.actor(),
        opId: o['op-id'],
      });
    },
  },
  'review report': {
    summary: 'Produce the report, once every finding has the decisions it needs.',
    options: {},
    run: (o, h) => h.review().report({ actor: h.actor(), opId: o['op-id'] }),
  },
  'review resolve': {
    summary: 'Approve or reject an escalation. People only.',
    options: {
      escalation: { type: 'string' },
      decision: { type: 'string' },
      reason: { type: 'string' },
    },
    run: (o, h) =>
      h.review().resolveEscalation({
        id: need(o, 'escalation'),
        decision: need(o, 'decision'),
        reason: need(o, 'reason'),
        actor: h.actor(),
        opId: o['op-id'],
      }),
  },
  'review dispose': {
    summary:
      "Record what became of a reported finding, by finding number. A needs-judgment finding is a person's call.",
    // --note-file reads the note from a file, or stdin with -, so text copied
    // from a pull request never passes through a shell string.
    options: {
      finding: { type: 'string' },
      as: { type: 'string' },
      note: { type: 'string' },
      'note-file': { type: 'string' },
    },
    run: (o, h) => {
      if (o.note != null && o['note-file'] != null)
        throw new UsageError('use --note or --note-file, not both');
      const note = o['note-file'] == null ? (o.note ?? null) : h.text(o['note-file']).trim();
      return h.review().dispose({
        finding: number(o, 'finding'),
        as: need(o, 'as'),
        note,
        actor: h.actor(),
        opId: o['op-id'],
      });
    },
  },
  'review link': {
    summary:
      "Record the host's review thread that carries a finding, such as a pull request comment, by finding number.",
    options: { finding: { type: 'string' }, thread: { type: 'string' }, url: { type: 'string' } },
    run: (o, h) =>
      h.review().link({
        finding: number(o, 'finding'),
        thread: need(o, 'thread'),
        url: o.url ?? null,
        actor: h.actor(),
        opId: o['op-id'],
      }),
  },
  'review classify': {
    summary:
      'Classify the change as a whole, such as deps-patch or feature. Evidence for the merge policy, never permission.',
    options: {
      category: { type: 'string' },
      probability: { type: 'string' },
      rationale: { type: 'string' },
      'classifier-model': { type: 'string' },
      'classifier-family': { type: 'string' },
      head: { type: 'string' },
    },
    run: (o, h) =>
      h.review().classify({
        category: need(o, 'category'),
        probability: Number(need(o, 'probability')),
        rationale: o.rationale ?? null,
        classifier: { model: need(o, 'classifier-model'), family: o['classifier-family'] ?? null },
        head: h.head(need(o, 'head')),
        actor: h.actor(),
        opId: o['op-id'],
      }),
  },
  'review post': {
    summary:
      "Post the report to the host once, as one comment-only review with a comment on each finding's line. Needs actions.post in the trusted policy.",
    options: { target: { type: 'string' } },
    run: (o, h) =>
      postReview({
        review: h.review(),
        git: h.git,
        target: () => h.target(o.target),
        change: { repo: need(o, 'repo'), key: need(o, 'key') },
        host: () => h.host(h.target(o.target)),
        actor: h.actor(),
        opId: o['op-id'],
        warn: h.policyWarn,
      }),
  },
  'threads list': {
    summary: 'The unresolved review threads on the pull request or merge request --key.',
    options: { target: { type: 'string' } },
    readOnly: true,
    noRef: true,
    run: (o, h) => {
      const change = { repo: need(o, 'repo'), key: need(o, 'key') };
      return openThreads(h.host(h.target(o.target)), change);
    },
  },
  'threads reply': {
    summary:
      'Reply to a review thread with the text in --body-file, or - for stdin. Needs actions.post in the trusted policy.',
    // The text comes from a file or stdin, never from a shell string.
    options: {
      thread: { type: 'string' },
      'body-file': { type: 'string' },
      'expect-comments': { type: 'string' },
      target: { type: 'string' },
    },
    noRef: true,
    run: (o, h) => {
      const change = { repo: need(o, 'repo'), key: need(o, 'key') };
      const thread = need(o, 'thread');
      const expected = expectComments(o);
      const file = need(o, 'body-file');
      const actor = h.actor();
      const body = h.text(file).trim();
      if (!body) throw new UsageError(`${file}: the reply is empty`);
      const target = h.target(o.target);
      checkPostAllowed(h.git(), target, 'the reply', h.policyWarn);
      const host = h.host(target);
      checkThread(host, change, thread, expected, 'the reply');
      host.reply(change, thread, body);
      return { replied: true, thread, actor };
    },
  },
  'threads resolve': {
    summary: 'Resolve a review thread. Needs actions.post in the trusted policy.',
    options: {
      thread: { type: 'string' },
      'expect-comments': { type: 'string' },
      target: { type: 'string' },
    },
    noRef: true,
    run: (o, h) => {
      const change = { repo: need(o, 'repo'), key: need(o, 'key') };
      const thread = need(o, 'thread');
      const expected = expectComments(o);
      const actor = h.actor();
      const target = h.target(o.target);
      checkPostAllowed(h.git(), target, 'the resolution', h.policyWarn);
      const host = h.host(target);
      checkThread(host, change, thread, expected, 'the resolution');
      host.resolve(change, thread);
      return { resolved: true, thread, actor };
    },
  },
  'eligibility check': {
    summary:
      'Decide whether the reviewed change may merge under the policy: eligible, blocked or escalate, with every reason. Never merges.',
    options: { pr: { type: 'string' }, facts: { type: 'string' }, target: { type: 'string' } },
    readOnly: true,
    run: (o, h) => evaluateEligibility({ state: h.review().read(), facts: h.facts(o.facts) }),
  },
  'merge dry-run': {
    summary:
      'Decide eligibility, recheck it from fresh facts, and show what a merge would do. Never merges.',
    options: {
      pr: { type: 'string' },
      facts: { type: 'string' },
      'recheck-facts': { type: 'string' },
      target: { type: 'string' },
    },
    readOnly: true,
    run: (o, h) => {
      const review = h.review();
      const eligibility = evaluateEligibility({ state: review.read(), facts: h.facts(o.facts) });
      return prepareMerge({
        eligibility,
        recheck: () =>
          evaluateEligibility({
            state: review.read(),
            facts: h.facts(o['recheck-facts'] ?? o.facts),
          }),
        executor: dryRunExecutor,
        repo: o.repo,
        number: o.pr ?? o.key,
      });
    },
  },
  'review next': {
    summary: 'What the review needs next, and who it waits on.',
    options: {},
    readOnly: true,
    run: (_o, h) => next(h.review().read()),
  },
  'review status': {
    summary: 'The full review state, with candidates and findings by number.',
    options: {},
    readOnly: true,
    run: (_o, h) => publicState(h.review().read()),
  },
  inbox: {
    summary: 'Everything waiting on a person, across reviews.',
    options: {},
    readOnly: true,
    noRef: true,
    run: (o, h) => {
      const references = listReviews(h.root()).filter((r) => !o.repo || r.repo === o.repo);
      // One review this build cannot read must not hide the others. It is
      // listed for a person instead.
      const items: InboxItem[] = [];
      const readable: { ref: ReviewId; state: ReviewState }[] = [];
      for (const reference of references) {
        try {
          readable.push({ ref: reference, state: openReview(h.root(), reference).read() });
        } catch (error) {
          items.push({
            repo: reference.repo,
            key: reference.key,
            round: null,
            code: 'unreadable',
            ask: `this review cannot be read (${String(errorCode(error) ?? 'error')}): ${messageOf(error).split('\n', 1)[0]}`,
          });
        }
      }
      return [...inbox(readable), ...items];
    },
  },
  'review workdir': {
    summary:
      "The review's work directory for scratch files, created if missing, with a lease that keeps gc away. --lease <id> renews a lease; --release ends it.",
    options: {
      lease: { type: 'string' },
      'lease-hours': { type: 'string' },
      pid: { type: 'string' },
      release: { type: 'boolean' },
    },
    run: (o, h) => {
      const reference = { repo: need(o, 'repo'), key: need(o, 'key') };
      if (o.release) {
        if (o['lease-hours'] != null || o.pid != null)
          throw new UsageError('--release takes only --lease');
        return releaseWorkdir(h.root(), reference, { lease: need(o, 'lease'), actor: h.actor() });
      }
      const hours =
        o['lease-hours'] == null
          ? DEFAULT_LEASE_MS / 3_600_000
          : wholeNumber('lease-hours', o['lease-hours'], 'hours');
      const pid = o.pid == null ? null : wholeNumber('pid', o.pid, 'a process ID');
      return workdir(h.root(), reference, {
        actor: h.actor(),
        lease: o.lease ?? null,
        leaseMs: hours * 3_600_000,
        pid,
      });
    },
  },
  workdirs: {
    summary:
      "Every review's work directory: in use, protected, in review, paused, done or idle, and whether gc may remove it.",
    options: { 'idle-days': { type: 'string' }, offline: { type: 'boolean' } },
    readOnly: true,
    noRef: true,
    run: (o, h) => gcPlan(o, h),
  },
  gc: {
    summary:
      'Remove the work directories that are done or idle. A dry run unless --apply. Never removes one in use or with git work, or any review history.',
    options: {
      'idle-days': { type: 'string' },
      apply: { type: 'boolean' },
      offline: { type: 'boolean' },
    },
    noRef: true,
    run: (o, h) => {
      // Removing files changes state, so it needs an actor; a dry run does not.
      const actor = o.apply ? h.actor() : null;
      const plan = gcPlan(o, h);
      return o.apply
        ? { applied: true, actor, ...applyGc(h.root(), plan, { checkRepo: repositoryWorkState }) }
        : { applied: false, ...plan };
    },
    // The whole result is printed either way; a directory that could not be
    // removed makes the run fail after it.
    failure: (output) => {
      // gc's run printed this, so it is gc's output.
      const out = output as GcOutput;
      const failed = out.applied ? out.items.filter((item) => item.status === 'failed') : [];
      if (failed.length === 0) return null;
      return {
        code: 'store/remove-failed',
        message: `${failed.length} work ${failed.length === 1 ? 'directory' : 'directories'} could not be removed`,
        reasons: failed.map((item) => ({ ...item.reasons[0], path: item.path })),
      };
    },
  },
  'policy check': {
    summary: 'Validate a policy file, or show the trusted policy for a target ref.',
    options: { file: { type: 'string' }, target: { type: 'string' }, head: { type: 'string' } },
    readOnly: true,
    noRef: true,
    run: (o, h) => {
      if (o.file) {
        const p = parsePolicy(readFileSync(o.file), { kind: 'file', path: o.file });
        return {
          valid: true,
          version: p.version,
          warnings: p.warnings,
          policy: p.policy,
          effectiveDigest: p.effectiveDigest,
        };
      }
      const t = trustedPolicy({
        git: h.git(),
        targetRef: h.target(o.target),
        head: o.head ?? 'HEAD',
        warn: h.policyWarn,
      });
      return {
        valid: true,
        source: t.trusted.source,
        warnings: t.trusted.warnings,
        policy: t.trusted.policy,
        effectiveDigest: t.trusted.effectiveDigest,
        proposed: t.proposed,
        escalations: t.escalations,
      };
    },
  },
  migrate: {
    summary:
      'Rename agent-review.json to ptal.json with git mv. The rename is staged, not committed.',
    options: {},
    noRef: true,
    run: (o) => migratePolicyFile(o.cwd ?? process.cwd()),
  },
};

const list = (s: string | undefined): string[] =>
  s
    ? s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    : [];

/**
 * A required option's value.
 * @param o The parsed options.
 * @param name The option's name, without --.
 * @returns Its value.
 */
function need(o: Options, name: ValueOption): string {
  const value = o[name];
  if (value == null || value === '') throw new UsageError(`--${name} is required`);
  return value;
}

// Candidates and findings are named by the numbers the harness shows: 1, 2,
// 3. An internal key such as F2 is refused, so it never becomes a habit.
/**
 * Reads a candidate or finding number.
 * @param name The option's name, for the error.
 * @param s The text given.
 * @returns The number.
 */
function toNumber(name: string, s: string): number {
  if (/^[1-9][0-9]*$/.test(s)) return Number(s);
  if (/^F[0-9]+$/i.test(s))
    throw new UsageError(`--${name} takes a number as the harness shows it, such as 2, not ${s}`);
  throw new UsageError(`--${name} takes a number from 1, got ${JSON.stringify(s)}`);
}
const number = (o: Options, name: ValueOption): number => toNumber(name, need(o, name));
/**
 * Reads a whole number, zero or more.
 * @param name The option's name, for the error.
 * @param s The text given.
 * @param what What it counts, for the error.
 * @returns The number.
 */
function wholeNumber(name: string, s: string, what = 'days'): number {
  if (/^[0-9]+$/.test(s)) return Number(s);
  throw new UsageError(`--${name} takes a whole number of ${what}, got ${JSON.stringify(s)}`);
}

/**
 * Plans gc from the command's options.
 * @param o The parsed options.
 * @param h The command's helpers.
 * @returns The gc plan.
 */
function gcPlan(o: Options, h: Helpers): GcPlan {
  const idleDays =
    o['idle-days'] == null ? DEFAULT_IDLE_DAYS : wholeNumber('idle-days', o['idle-days']);
  const host = githubAdapter();
  const hostState = o.offline
    ? () => null
    : (reference: ReviewId) => host.changeState({ repo: reference.repo, key: reference.key });
  return planGc(h.root(), {
    idleDays,
    repo: o.repo ?? null,
    hostState,
    checkRepo: repositoryWorkState,
  });
}
/**
 * The number of comments --expect-comments says a thread has, if given.
 * @param o The parsed options.
 * @returns The number, or null when it is not given.
 */
function expectComments(o: Options): number | null {
  const value = o['expect-comments'];
  if (value == null) return null;
  if (/^[1-9][0-9]*$/.test(value)) return Number(value);
  throw new UsageError(
    `--expect-comments takes the number of comments the thread had when read, from 1, got ${JSON.stringify(value)}`
  );
}
const numbers = (o: Options, name: ValueOption): number[] =>
  list(need(o, name)).map((s) => toNumber(name, s));

// A file the caller named that cannot be read is a usage error, exit 2.
/**
 * Reads a text file the caller named, or stdin for -.
 * @param path The file, or - for stdin.
 * @param stdin Reads stdin, in place of the process's own.
 * @returns Its text.
 */
function readText(path: string, stdin?: () => string): string {
  try {
    if (path === '-' && stdin) return stdin();
    return readFileSync(path === '-' ? 0 : path, 'utf8');
  } catch (error) {
    throw new UsageError(`${path}: cannot read (${String(errorCode(error) ?? messageOf(error))})`);
  }
}

/**
 * Reads a JSON file the caller named, or stdin for -.
 * @param path The file, or - for stdin.
 * @param stdin Reads stdin, in place of the process's own.
 * @returns The parsed JSON.
 */
function readJson(path: string, stdin?: () => string): unknown {
  try {
    return JSON.parse(readText(path, stdin));
  } catch (error) {
    throw new UsageError(`${path}: not valid JSON (${messageOf(error)})`);
  }
}

/**
 * The usage text.
 * @returns Every command, with the common options.
 */
function usage(): string {
  const lines = ['Usage: ptal <command> [options]', '', 'Commands:'];
  for (const [name, c] of Object.entries(COMMANDS)) lines.push(`  ${name.padEnd(18)} ${c.summary}`);
  lines.push(
    '',
    'Common options: --repo owner/name --key <pr|branch> --actor human:<name>|agent:<runtime> --state <dir> --cwd <repo dir> --op-id <id>',
    'The actor can also come from PTAL_ACTOR. Every mutating command needs one.',
    'Output is JSON, or short text at a terminal. --json and --text choose explicitly.'
  );
  return lines.join('\n');
}

// Commander prints nothing itself: the usage and every error are worded here.
const SILENT = { writeOut: () => {}, writeErr: () => {}, outputError: () => {} };

/**
 * Settings every command shares: no built-in help, no output of its own, and
 * errors thrown to main() rather than exiting the process.
 * @param command The command.
 * @returns The same command.
 */
function quiet<C extends Command>(command: C): C {
  return command
    .helpOption(false)
    .helpCommand(false)
    .configureOutput(SILENT)
    .showSuggestionAfterError(false)
    .exitOverride();
}

/**
 * How an option is named in a message: -h, --help when it has a short form.
 * @param option The option.
 * @returns Its name.
 */
const shown = (option: Option): string =>
  option.short ? `${option.short}, ${option.long}` : String(option.long);

/**
 * One command, such as review start: its own options, and usage errors worded
 * as the command line always has.
 */
class Leaf extends Command {
  fullName: string;
  onParse: (name: string) => void;

  /**
   * @param name The command's full name, such as review start.
   * @param onParse Called when this command parses its options.
   */
  constructor(name: string, onParse: (name: string) => void) {
    super(name.split(' ').at(-1));
    this.fullName = name;
    this.onParse = onParse;
  }

  /**
   * Reads the arguments in order and refuses the first that is a positional
   * argument, or an option whose value looks like an option, such as
   * --reason --json: the caller most likely forgot the value. Commander would
   * take --json as the value; --reason=--json says it is meant. At an option
   * this command does not have, commander reports the error instead, so the
   * first problem is the one named.
   * @param cliArguments This command's arguments.
   * @returns Commander's parse.
   */
  override parseOptions(cliArguments: string[]): ParseOptionsResult {
    this.onParse(this.fullName);
    for (let index = 0; index < cliArguments.length; index += 1) {
      const argument = cliArguments[index] ?? '';
      const positional =
        argument === '--'
          ? cliArguments[index + 1]
          : argument === '-' || !argument.startsWith('-')
            ? argument
            : undefined;
      if (argument === '--' && positional === undefined) break;
      if (positional !== undefined) {
        throw new UsageError(
          `Unexpected argument '${positional}'. This command does not take positional arguments`
        );
      }
      const [flag = argument] = argument.startsWith('--') ? argument.split('=', 1) : [argument];
      const option = this.options.find((o) => o.long === flag || o.short === flag);
      if (!option || (flag !== argument && !option.required)) break;
      if (flag !== argument || !option.required) continue;
      const value = cliArguments[index + 1];
      if (value !== undefined && value.length > 1 && value.startsWith('-')) {
        throw new UsageError(
          [
            `Option '${shown(option)}' argument is ambiguous.`,
            `Did you forget to specify the option argument for '${option.long}'?`,
            `To specify an option argument starting with a dash use '${option.long}=-XYZ'.`,
          ].join('\n')
        );
      }
      index += 1;
    }
    return super.parseOptions(cliArguments);
  }

  /**
   * A commander error as the usage error the command line gives.
   * @param error Commander's error.
   * @returns The usage error.
   */
  usageError(error: CommanderError): UsageError {
    switch (error.code) {
      case 'commander.unknownOption': {
        // Commander names the whole argument, such as --json=1 or --bogus=1.
        const flag = error.message.slice("error: unknown option '".length, -1);
        const name = flag.startsWith('--') ? (flag.split('=', 1)[0] ?? flag) : flag;
        // A flag given a value with = is known, but takes none.
        const known = flag.includes('=') && this.options.find((o) => o.long === name);
        return new UsageError(
          known ? `Option '${shown(known)}' does not take an argument` : `Unknown option '${name}'`
        );
      }
      case 'commander.optionMissingArgument': {
        return new UsageError(error.message.replace(/^error: option/, 'Option'));
      }
      case 'commander.excessArguments': {
        return new UsageError(
          `Unexpected argument '${this.args[0]}'. This command does not take positional arguments`
        );
      }
      default: {
        return new UsageError(error.message.replace(/^error: /, ''));
      }
    }
  }
}

/**
 * The command line: a commander program with one command for each entry in
 * COMMANDS.
 * @param onParse Called with a command's name when it parses its options.
 * @param onRun Called with a command's name, its spec and its options to run it.
 * @returns The program.
 */
function program(
  onParse: (name: string) => void,
  onRun: (name: string, spec: CommandSpec, o: Options) => void
): Command {
  const root = quiet(new Command('ptal'));
  const groups = new Map<string, Command>();
  for (const [name, spec] of Object.entries(COMMANDS)) {
    const words = name.split(' ');
    let parent = root;
    if (words.length > 1) {
      const group = words[0] ?? '';
      parent = groups.get(group) ?? quiet(new Command(group));
      if (!groups.has(group)) {
        groups.set(group, parent);
        root.addCommand(parent);
      }
    }
    const leaf = new Leaf(name, onParse);
    quiet(leaf).allowExcessArguments(false);
    leaf.exitOverride((error) => {
      throw leaf.usageError(error);
    });
    const options = Object.entries({ ...COMMON, ...spec.options });
    for (const [option, definition] of options) {
      const short = 'short' in definition ? `-${definition.short}, ` : '';
      leaf.option(`${short}--${option}${definition.type === 'string' ? ' <value>' : ''}`);
    }
    leaf.action(() => {
      const values = leaf.opts<Record<string, unknown>>();
      // Every option was declared above from COMMON and spec.options, so
      // commander's values have the names and types Options lists.
      const o: Record<string, unknown> = {};
      for (const option of leaf.options) {
        const value = values[option.attributeName()];
        if (value !== undefined) o[option.name()] = value;
      }
      onRun(name, spec, o as Options);
    });
    parent.addCommand(leaf);
  }
  return root;
}

/**
 * Runs one command.
 * @param argv The arguments after the program name.
 * @param io The environment and where output goes.
 * @returns The exit code: 0, 1 when refused or failed, 2 for a usage error.
 */
export function main(argv: readonly unknown[], io: CliIo = {}): number {
  const { stdout = process.stdout, stderr = process.stderr } = io;
  const first = argv[0];
  if (
    argv.length === 0 ||
    (typeof first === 'string' && ['-h', '--help', 'help'].includes(first))
  ) {
    stdout.write(`${usage()}\n`);
    return 0;
  }
  let exitCode = 2;
  let parsing: string | null = null;
  const cli = program(
    (name) => {
      parsing = name;
    },
    (name, spec, o) => {
      exitCode = runCommand(name, spec, o, io);
    }
  );
  try {
    cli.parse(argv.map(String), { from: 'user' });
    return exitCode;
  } catch (error) {
    if (parsing && error instanceof UsageError) {
      stderr.write(`ptal ${parsing}: ${error.message}\n`);
      return 2;
    }
    // No command was named, or it does not exist.
    if (error instanceof CommanderError) {
      stderr.write(`${usage()}\n`);
      return 2;
    }
    throw error;
  }
}

/**
 * Runs one command whose options are parsed.
 * @param name The command, such as review start.
 * @param command Its spec.
 * @param o Its options.
 * @param io The environment and where output goes.
 * @param io.env The environment variables.
 * @param io.stdout Where output goes.
 * @param io.stderr Where errors go.
 * @param io.host Chooses the host adapter, in place of the real host.
 * @param io.stdin Reads standard input, in place of the process's own.
 * @returns The exit code.
 */
function runCommand(
  name: string,
  command: CommandSpec,
  o: Options,
  {
    env: environment = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    host: hostFor,
    stdin,
  }: CliIo
): number {
  let isTextOut = false;
  try {
    if (o.help) {
      stdout.write(
        `ptal ${name}: ${command.summary}\nOptions: ${
          Object.keys(command.options)
            .map((k) => `--${k}`)
            .join(' ') || '(none)'
        }\n`
      );
      return 0;
    }
    const cwd = o.cwd ?? process.cwd();
    let gitCache: LocalGit | undefined;
    let rootCache: string | undefined;
    const warned = new Set<string>();
    const h: Helpers = {
      warn: (message) => {
        if (warned.has(message)) return;
        warned.add(message);
        stderr.write(`ptal: warning: ${message}\n`);
      },
      policyWarn: (warning) => h.warn(warning.message),
      // --state, else the variables and default directory; the default may
      // first be copied from an older one, once.
      root: () =>
        (rootCache ??= o.state ?? cliStateRoot(environment, environment.HOME || homedir(), h.warn)),
      git: () => (gitCache ??= gitAdapter(cwd)),
      head: (reference) =>
        /^[0-9a-f]{40}$/.test(reference) ? reference : h.git().resolveCommit(reference),
      actor: () => {
        let a = o.actor ?? environment.PTAL_ACTOR;
        if (!a && environment.AGENT_REVIEW_ACTOR) {
          a = environment.AGENT_REVIEW_ACTOR;
          h.warn('AGENT_REVIEW_ACTOR is an old name: set PTAL_ACTOR instead');
        }
        if (!a)
          throw new UsageError(
            '--actor is required: human:<name> or agent:<runtime> (or set PTAL_ACTOR)'
          );
        return a;
      },
      // The target branch: --target, else the remote's default branch (such
      // as origin/main), else main.
      target: (flag) => flag ?? h.git().defaultTarget() ?? 'main',
      review: () => {
        if (command.noRef) throw new Error('internal: command has no review');
        const reference = { repo: need(o, 'repo'), key: need(o, 'key') };
        const review = openReview(h.root(), reference);
        // A v1 ledger is imported on first read, while the review has no
        // events of its own. The v1 file is never changed.
        if (review.log.read().seq === 0)
          importLegacyV1(review.log, reference, legacyV1Path(h.root(), reference));
        return review;
      },
      // Facts for eligibility: from a file, or fresh from the code host plus
      // the local repository. Read again on every call, so a recheck is real.
      facts: (file) => {
        // A file's facts are the caller's word, so they are marked as such
        // whatever the file says; only fetched facts carry the host's kind,
        // "github" or "gitlab". eligibility treats every fact as possibly
        // missing, so the file's JSON is taken as facts and checked there.
        if (file) return { ...(readJson(file, stdin) as EligibilityFacts), source: 'file' };
        if (!o.pr)
          throw new UsageError(
            'give --pr <number> to read facts from the code host, or --facts <file>'
          );
        const round = activeRound(h.review().read());
        const adapter = h.host(o.target ?? round?.binding.target.ref ?? h.target(undefined));
        const host = adapter.eligibilityFacts({ repo: need(o, 'repo'), key: o.pr });
        if (!round)
          return { ...host, mergeBase: null, policyDigest: null, dependencyChanges: null };
        const git = h.git();
        let local: LocalFacts;
        try {
          // The same ref the review was bound to, so the merge base and policy
          // are computed the same way; eligibility checks it against the host.
          local = localFacts({
            git,
            round,
            targetRef: o.target ?? round.binding.target.ref,
            head: host.head,
            warn: h.policyWarn,
          });
        } catch (error) {
          const reference =
            adapter.kind === 'gitlab' ? `merge-requests/${o.pr}/head` : `pull/${o.pr}/head`;
          throw new UsageError(
            `${messageOf(error)}. Fetch the change first: git fetch origin ${reference}`
          );
        }
        return {
          ...host,
          source: adapter.kind,
          localTarget: local.target,
          mergeBase: local.mergeBase,
          policyDigest: local.policyDigest,
          dependencyChanges: npmDependencyChanges(git, local.mergeBase, host.head),
        };
      },
      // The host: from the origin remote, the user's configuration, then
      // the trusted policy at the target. Only a command that calls the
      // host chooses one, so the others run without its CLI.
      host: (target) =>
        hostFor
          ? hostFor(target)
          : hostAdapterFor(
              chooseHost({
                git: h.git(),
                targetRef: target,
                repo: o.repo ?? null,
                environment,
                warn: h.policyWarn,
              })
            ),
      text: (file) => readText(file, stdin),
      json: (file) => readJson(file, stdin),
    };
    if (o.json && o.text) throw new UsageError('use --json or --text, not both');
    isTextOut = o.text || (!o.json && Boolean(stdout.isTTY));
    const result = command.run(o, h);
    const mutation = isMutation(result)
      ? { changed: result.changed, next: next(result.state) }
      : null;
    const out: unknown = mutation ?? result;
    if (isTextOut) {
      const text = mutation
        ? `${mutation.changed ? 'recorded' : 'no change (already recorded)'}\n${renderNext(mutation.next)}`
        : renderText(name, out);
      stdout.write(`${text}\n`);
    } else stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    const failure = command.failure?.(out);
    if (failure) {
      stderr.write(
        isTextOut ? `${renderError(failure)}\n` : `${JSON.stringify({ error: failure }, null, 2)}\n`
      );
      return 1;
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`ptal ${name}: ${error.message}\n`);
      return 2;
    }
    const code = errorCode(error);
    if (code && /^(workflow|policy|store|host)\//.test(String(code))) {
      // A WorkflowError, PolicyError, StoreError or HostError: a message,
      // with reasons or errors.
      const refusal = error as Refusal;
      stderr.write(
        isTextOut
          ? `${renderError(refusal)}\n`
          : `${JSON.stringify({ error: { code, message: refusal.message.split('\n', 1)[0], reasons: refusal.reasons ?? refusal.errors ?? [] } }, null, 2)}\n`
      );
      return 1;
    }
    stderr.write(`ptal ${name}: ${messageOf(error)}\n`);
    return 1;
  }
}

/**
 * Whether a command's result is a recorded step, with the review's state.
 * @param result What the command's run returned.
 * @returns True for a mutation.
 */
function isMutation(result: unknown): result is Mutation {
  return result !== null && typeof result === 'object' && 'state' in result && 'changed' in result;
}

/**
 * A command's output as short text, for the commands that have it; JSON for the rest.
 * @param name The command, such as review next.
 * @param out What it printed.
 * @returns The text.
 */
function renderText(name: string, out: unknown): string {
  // The command's name says what its run returned.
  switch (name) {
    case 'review next': {
      return renderNext(out as Next);
    }
    case 'inbox': {
      return renderInbox(out as InboxItem[]);
    }
    case 'eligibility check': {
      return renderEligibility(out as Eligibility);
    }
    case 'gc': {
      return renderGc(out as GcOutput);
    }
    case 'workdirs': {
      return renderWorkdirs(out as GcPlan);
    }
    case 'review post': {
      return renderPost(out as PostResult);
    }
    case 'threads list': {
      return renderThreads(out as Thread[]);
    }
    case 'threads reply': {
      return `replied to ${(out as { thread: string }).thread}`;
    }
    case 'threads resolve': {
      return `resolved ${(out as { thread: string }).thread}`;
    }
    case 'review workdir': {
      const w = out as Workdir | { released: boolean; lease: string };
      return 'path' in w && w.path
        ? `${w.path}\nlease ${w.lease.id} until ${w.lease.expiresAt}`
        : `${'released' in w && w.released ? 'released' : 'no such lease'} ${String(w.lease)}`;
    }
    default: {
      return JSON.stringify(out, null, 2);
    }
  }
}
