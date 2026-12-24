// agent-review: the review harness on the command line. People and agents
// run the same commands. Output is JSON, unless stdout is a terminal or
// --text is given; --json forces JSON.
//
// This module has no side effects, so a consumer can bundle it and call
// main() itself. The bin is main.mjs. A refused step prints
// {"error": {code, message, reasons}} on stderr and exits 1; a usage error
// exits 2.
//
// Commander parses the command line. The usage text, each command's help
// and every usage error keep the wording they had before commander, so what
// people and agents see does not change.
import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { gitAdapter, repoWorkState } from '../adapters/git.mjs';
import {
  inbox,
  listReviews,
  next,
  openReview,
  parsePolicy,
  publicState,
  trustedPolicy,
  POLICY_FILE,
} from '../index.mjs';
import {
  renderEligibility,
  renderError,
  renderGc,
  renderInbox,
  renderNext,
  renderWorkdirs,
} from './render.mjs';
import { cliStateRoot } from './state-root.mjs';

// The state root the command line uses, for consumers that read the same
// reviews.
export { cliStateRoot } from './state-root.mjs';

import { githubFacts, pullState } from '../adapters/github.mjs';
import { npmDependencyChanges } from '../adapters/npm.mjs';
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
} from '../index.mjs';

class UsageError extends Error {}

const COMMON = {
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

const COMMANDS = {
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
        findings: o.findings ? readJson(o.findings) : [],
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
          o['rationale-file'] == null
            ? (o.rationale ?? null)
            : readText(o['rationale-file']).trim(),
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
      const note = o['note-file'] == null ? (o.note ?? null) : readText(o['note-file']).trim();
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
      const items = [];
      const readable = [];
      for (const reference of references) {
        try {
          readable.push({ ref: reference, state: openReview(h.root(), reference).read() });
        } catch (error) {
          items.push({
            repo: reference.repo,
            key: reference.key,
            round: null,
            code: 'unreadable',
            ask: `this review cannot be read (${error.code ?? 'error'}): ${error.message.split('\n', 1)[0]}`,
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
      if (!o.apply) return { applied: false, ...plan };
      return { applied: true, actor, ...applyGc(h.root(), plan, { checkRepo: repoWorkState }) };
    },
    // The whole result is printed either way; a directory that could not be
    // removed makes the run fail after it.
    failure: (out) => {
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
        path: POLICY_FILE,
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
};

const list = (s) =>
  s
    ? s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    : [];

/**
 * A required option's value.
 * @param {Record<string, any>} o The parsed options.
 * @param {string} name The option's name, without --.
 * @returns {any} Its value.
 */
function need(o, name) {
  if (o[name] == null || o[name] === '') throw new UsageError(`--${name} is required`);
  return o[name];
}

// Candidates and findings are named by the numbers the harness shows: 1, 2,
// 3. An internal key such as F2 is refused, so it never becomes a habit.
/**
 * Reads a candidate or finding number.
 * @param {string} name The option's name, for the error.
 * @param {string} s The text given.
 * @returns {number} The number.
 */
function toNumber(name, s) {
  if (/^[1-9][0-9]*$/.test(s)) return Number(s);
  if (/^F[0-9]+$/i.test(s))
    throw new UsageError(`--${name} takes a number as the harness shows it, such as 2, not ${s}`);
  throw new UsageError(`--${name} takes a number from 1, got ${JSON.stringify(s)}`);
}
const number = (o, name) => toNumber(name, need(o, name));
/**
 * Reads a whole number, zero or more.
 * @param {string} name The option's name, for the error.
 * @param {string} s The text given.
 * @param {string} [what] What it counts, for the error.
 * @returns {number} The number.
 */
function wholeNumber(name, s, what = 'days') {
  if (/^[0-9]+$/.test(s)) return Number(s);
  throw new UsageError(`--${name} takes a whole number of ${what}, got ${JSON.stringify(s)}`);
}

/**
 * Plans gc from the command's options.
 * @param {Record<string, any>} o The parsed options.
 * @param {any} h The command's helpers.
 * @returns {any} The gc plan.
 */
function gcPlan(o, h) {
  const idleDays =
    o['idle-days'] == null ? DEFAULT_IDLE_DAYS : wholeNumber('idle-days', o['idle-days']);
  const hostState = o.offline ? () => null : (reference) => pullState(reference);
  return planGc(h.root(), { idleDays, repo: o.repo ?? null, hostState, checkRepo: repoWorkState });
}
const numbers = (o, name) => list(need(o, name)).map((s) => toNumber(name, s));

// A file the caller named that cannot be read is a usage error, exit 2.
/**
 * Reads a text file the caller named, or stdin for -.
 * @param {string} path The file, or - for stdin.
 * @returns {string} Its text.
 */
function readText(path) {
  try {
    return readFileSync(path === '-' ? 0 : path, 'utf8');
  } catch (error) {
    throw new UsageError(`${path}: cannot read (${error.code ?? error.message})`);
  }
}

/**
 * Reads a JSON file the caller named, or stdin for -.
 * @param {string} path The file, or - for stdin.
 * @returns {any} The parsed JSON.
 */
function readJson(path) {
  try {
    return JSON.parse(readText(path));
  } catch (error) {
    throw new UsageError(`${path}: not valid JSON (${error.message})`);
  }
}

/**
 * The usage text.
 * @returns {string} Every command, with the common options.
 */
function usage() {
  const lines = ['Usage: agent-review <command> [options]', '', 'Commands:'];
  for (const [name, c] of Object.entries(COMMANDS)) lines.push(`  ${name.padEnd(18)} ${c.summary}`);
  lines.push(
    '',
    'Common options: --repo owner/name --key <pr|branch> --actor human:<name>|agent:<runtime> --state <dir> --cwd <repo dir> --op-id <id>',
    'The actor can also come from AGENT_REVIEW_ACTOR. Every mutating command needs one.',
    'Output is JSON, or short text at a terminal. --json and --text choose explicitly.'
  );
  return lines.join('\n');
}

// Commander prints nothing itself: the usage and every error are worded here.
const SILENT = { writeOut: () => {}, writeErr: () => {}, outputError: () => {} };

/**
 * Settings every command shares: no built-in help, no output of its own, and
 * errors thrown to main() rather than exiting the process.
 * @param {Command} command The command.
 * @returns {Command} The same command.
 */
function quiet(command) {
  return command
    .helpOption(false)
    .helpCommand(false)
    .configureOutput(SILENT)
    .showSuggestionAfterError(false)
    .exitOverride();
}

/**
 * How an option is named in a message: -h, --help when it has a short form.
 * @param {import('commander').Option} option The option.
 * @returns {string} Its name.
 */
const shown = (option) => (option.short ? `${option.short}, ${option.long}` : String(option.long));

/**
 * One command, such as review start: its own options, and usage errors worded
 * as the command line always has.
 */
class Leaf extends Command {
  /**
   * @param {string} name The command's full name, such as review start.
   * @param {(name: string) => void} onParse Called when this command parses its options.
   */
  constructor(name, onParse) {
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
   * @param {string[]} cliArguments This command's arguments.
   * @returns {{ operands: string[], unknown: string[] }} Commander's parse.
   */
  parseOptions(cliArguments) {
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
   * @param {CommanderError} error Commander's error.
   * @returns {UsageError} The usage error.
   */
  usageError(error) {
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
 * @param {(name: string) => void} onParse Called with a command's name when it parses its options.
 * @param {(name: string, o: Record<string, any>) => void} onRun Called with a command's name and options to run it.
 * @returns {Command} The program.
 */
function program(onParse, onRun) {
  const root = quiet(new Command('agent-review'));
  const groups = /** @type {Map<string, Command>} */ (new Map());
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
      const values = leaf.opts();
      const o = /** @type {Record<string, any>} */ ({});
      for (const option of leaf.options) {
        const value = values[option.attributeName()];
        if (value !== undefined) o[option.name()] = value;
      }
      onRun(name, o);
    });
    parent.addCommand(leaf);
  }
  return root;
}

/**
 * Runs one command.
 * @param {any[]} argv The arguments after the program name.
 * @param {{ env?: Record<string, string | undefined>, stdout?: any, stderr?: any }} [io] The environment and where output goes.
 * @returns {number} The exit code: 0, 1 when refused or failed, 2 for a usage error.
 */
export function main(argv, io = {}) {
  const { stdout = process.stdout, stderr = process.stderr } = io;
  if (argv.length === 0 || ['-h', '--help', 'help'].includes(argv[0])) {
    stdout.write(`${usage()}\n`);
    return 0;
  }
  let exitCode = 2;
  let parsing = null;
  const cli = program(
    (name) => {
      parsing = name;
    },
    (name, o) => {
      exitCode = runCommand(name, o, io);
    }
  );
  try {
    cli.parse(argv.map(String), { from: 'user' });
    return exitCode;
  } catch (error) {
    if (parsing && error instanceof UsageError) {
      stderr.write(`agent-review ${parsing}: ${error.message}\n`);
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
 * @param {string} name The command, such as review start.
 * @param {Record<string, any>} o Its options.
 * @param {{ env?: Record<string, string | undefined>, stdout?: any, stderr?: any }} io The environment and where output goes.
 * @returns {number} The exit code.
 */
function runCommand(
  name,
  o,
  { env: environment = process.env, stdout = process.stdout, stderr = process.stderr }
) {
  const command = COMMANDS[name];
  let isTextOut = false;
  try {
    if (o.help) {
      stdout.write(
        `agent-review ${name}: ${command.summary}\nOptions: ${
          Object.keys(command.options)
            .map((k) => `--${k}`)
            .join(' ') || '(none)'
        }\n`
      );
      return 0;
    }
    const cwd = o.cwd ?? process.cwd();
    let gitCache;
    const h = {
      root: () => o.state ?? cliStateRoot(environment),
      git: () => (gitCache ??= gitAdapter(cwd)),
      head: (reference) =>
        /^[0-9a-f]{40}$/.test(reference) ? reference : h.git().resolveCommit(reference),
      actor: () => {
        const a = o.actor ?? environment.AGENT_REVIEW_ACTOR;
        if (!a)
          throw new UsageError(
            '--actor is required: human:<name> or agent:<runtime> (or set AGENT_REVIEW_ACTOR)'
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
      // Facts for eligibility: from a file, or fresh from GitHub plus the
      // local repository. Read again on every call, so a recheck is real.
      facts: (file) => {
        // A file's facts are the caller's word, so they are marked as such
        // whatever the file says; only fetched facts are "github".
        if (file) return { ...readJson(file), source: 'file' };
        if (!o.pr)
          throw new UsageError('give --pr <number> to read facts from GitHub, or --facts <file>');
        const host = githubFacts({ repo: need(o, 'repo'), number: o.pr });
        const round = activeRound(h.review().read());
        if (!round)
          return { ...host, mergeBase: null, policyDigest: null, dependencyChanges: null };
        const git = h.git();
        let local;
        try {
          // The same ref the review was bound to, so the merge base and policy
          // are computed the same way; eligibility checks it against the host.
          local = localFacts({
            git,
            round,
            targetRef: o.target ?? round.binding.target.ref,
            head: host.head,
          });
        } catch (error) {
          throw new UsageError(
            `${error.message}. Fetch the pull request first: git fetch origin pull/${o.pr}/head`
          );
        }
        return {
          ...host,
          source: 'github',
          localTarget: local.target,
          mergeBase: local.mergeBase,
          policyDigest: local.policyDigest,
          dependencyChanges: npmDependencyChanges(git, local.mergeBase, host.head),
        };
      },
    };
    if (o.json && o.text) throw new UsageError('use --json or --text, not both');
    isTextOut = o.text || (!o.json && Boolean(stdout.isTTY));
    const result = command.run(o, h);
    const mutation =
      result && typeof result === 'object' && 'state' in result && 'changed' in result;
    const out = mutation ? { changed: result.changed, next: next(result.state) } : result;
    if (isTextOut) {
      const text = mutation
        ? `${result.changed ? 'recorded' : 'no change (already recorded)'}\n${renderNext(out.next)}`
        : name === 'review next'
          ? renderNext(out)
          : name === 'inbox'
            ? renderInbox(out)
            : name === 'eligibility check'
              ? renderEligibility(out)
              : name === 'gc'
                ? renderGc(out)
                : name === 'workdirs'
                  ? renderWorkdirs(out)
                  : name === 'review workdir'
                    ? out.path
                      ? `${out.path}\nlease ${out.lease.id} until ${out.lease.expiresAt}`
                      : `${out.released ? 'released' : 'no such lease'} ${out.lease}`
                    : JSON.stringify(out, null, 2);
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
      stderr.write(`agent-review ${name}: ${error.message}\n`);
      return 2;
    }
    if (error.code && /^(workflow|policy|store)\//.test(error.code)) {
      stderr.write(
        isTextOut
          ? `${renderError(error)}\n`
          : `${JSON.stringify({ error: { code: error.code, message: error.message.split('\n', 1)[0], reasons: error.reasons ?? error.errors ?? [] } }, null, 2)}\n`
      );
      return 1;
    }
    stderr.write(`agent-review ${name}: ${error.message}\n`);
    return 1;
  }
}
