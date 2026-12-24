// agent-review: the review harness on the command line. People and agents
// run the same commands. Output is JSON, unless stdout is a terminal or
// --text is given; --json forces JSON.
//
// This module has no side effects, so a consumer can bundle it and call
// main() itself. The bin is main.ts. A refused step prints
// {"error": {code, message, reasons}} on stderr and exits 1; a usage error
// exits 2.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { ParseArgsOptionsConfig } from "node:util";
import { gitAdapter, repoWorkState } from "../adapters/git.ts";
import type { GitAdapter } from "../adapters/git.ts";
import type { Eligibility, Facts } from "../core/decide/eligibility.ts";
import type { HostState } from "../core/workflow/workdirs.ts";
import type { MutateResult, Review } from "../core/workflow/review.ts";
import type { Next } from "../core/workflow/next.ts";
import type { GcOutput, Refusal } from "./render.ts";
import {
  inbox,
  listReviews,
  next,
  openReview,
  parsePolicy,
  publicState,
  trustedPolicy,
  POLICY_FILE,
} from "../index.ts";
import { renderEligibility, renderError, renderGc, renderInbox, renderNext, renderWorkdirs } from "./render.ts";
import { cliStateRoot } from "./state-root.ts";

// The state root the command line uses, for consumers that read the same
// reviews.
export { cliStateRoot };
import { githubFacts, pullState } from "../adapters/github.ts";
import { npmDependencyChanges } from "../adapters/npm.ts";
import { activeRound, applyGc, dryRunExecutor, evaluateEligibility, importLegacyV1, legacyV1Path, localFacts, planGc, prepareMerge, releaseWorkdir, workdir, DEFAULT_IDLE_DAYS, DEFAULT_LEASE_MS } from "../index.ts";

class UsageError extends Error {}

// Every option any command takes. parseArgs checks each command's options
// strictly, so a command only ever sees its own, with these types.
type BooleanOption = "json" | "text" | "help" | "past-cap" | "release" | "offline" | "apply";
type StringOption =
  | "repo"
  | "key"
  | "actor"
  | "state"
  | "cwd"
  | "op-id"
  | "target"
  | "head"
  | "lenses"
  | "depth"
  | "user-depth"
  | "slot"
  | "status"
  | "model"
  | "family"
  | "findings"
  | "reason"
  | "runner"
  | "into"
  | "duplicates"
  | "candidate"
  | "kind"
  | "label"
  | "probability"
  | "rationale"
  | "rationale-file"
  | "verifier-model"
  | "verifier-family"
  | "escalation"
  | "decision"
  | "finding"
  | "as"
  | "note"
  | "note-file"
  | "thread"
  | "url"
  | "category"
  | "classifier-model"
  | "classifier-family"
  | "pr"
  | "facts"
  | "recheck-facts"
  | "lease"
  | "lease-hours"
  | "pid"
  | "idle-days"
  | "file";
type Options = { [K in BooleanOption]?: boolean } & { [K in StringOption]?: string };
type OptionSpecs = { [K in BooleanOption]?: { type: "boolean"; short?: string } } & { [K in StringOption]?: { type: "string" } };

// What a command can ask for: the state root, git, the actor, the review.
interface Helpers {
  root(): string;
  git(): GitAdapter;
  head(ref: string): string;
  actor(): string;
  target(flag: string | undefined): string;
  review(): Review;
  facts(file: string | undefined): Facts;
}

// A failure a command reports after printing its whole result.
interface Failure {
  code: string;
  message: string;
  reasons: { code: string; message: string; path?: string }[];
}

interface Command {
  summary: string;
  options: OptionSpecs;
  readOnly?: boolean;
  noRef?: boolean;
  run: (o: Options, h: Helpers) => unknown;
  failure?: (out: unknown) => Failure | null;
}

const COMMON: OptionSpecs = {
  repo: { type: "string" },
  key: { type: "string" },
  actor: { type: "string" },
  state: { type: "string" },
  cwd: { type: "string" },
  "op-id": { type: "string" },
  json: { type: "boolean" },
  text: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};

const COMMANDS: Record<string, Command> = {
  "review start": {
    summary: "Start a review round bound to the head, merge base and trusted policy, or confirm the current one.",
    options: { target: { type: "string" }, head: { type: "string" }, lenses: { type: "string" }, depth: { type: "string" }, "user-depth": { type: "string" }, "past-cap": { type: "boolean" } },
    run: (o, h) => h.review().start({ git: h.git(), targetRef: h.target(o.target), head: o.head ?? "HEAD", lenses: list(o.lenses), depth: o.depth ?? null, userDepth: o["user-depth"] ?? null, pastCap: o["past-cap"] === true, actor: h.actor(), opId: o["op-id"] }),
  },
  "review run": {
    summary: "Record one reviewer slot's run: ok with findings, or failed or skipped with a reason.",
    options: { slot: { type: "string" }, status: { type: "string" }, model: { type: "string" }, family: { type: "string" }, findings: { type: "string" }, reason: { type: "string" }, runner: { type: "string" }, head: { type: "string" } },
    run: (o, h) =>
      h.review().recordRun({
        slot: need(o, "slot"),
        status: need(o, "status"),
        model: o.model ?? null,
        family: o.family ?? null,
        findings: o.findings ? readJson(o.findings) : [],
        reason: o.reason ?? null,
        // Runs recorded from the command line are always attested.
        runner: { kind: "attested", name: o.runner ?? "cli" },
        head: h.head(need(o, "head")),
        actor: h.actor(),
        opId: o["op-id"],
      }),
  },
  "review accept-gap": {
    summary: "Let the panel go ahead without a slot that did not run. People only.",
    options: { slot: { type: "string" }, reason: { type: "string" } },
    run: (o, h) => h.review().acceptGap({ slot: need(o, "slot"), reason: need(o, "reason"), actor: h.actor(), opId: o["op-id"] }),
  },
  "review advance": {
    summary: "Move from reviewing to verifying, once the panel is complete.",
    options: {},
    run: (o, h) => h.review().advance({ actor: h.actor(), opId: o["op-id"] }),
  },
  "review merge": {
    summary: "Mark candidates as duplicates of a primary candidate, by candidate number.",
    options: { into: { type: "string" }, duplicates: { type: "string" } },
    run: (o, h) => h.review().merge({ into: number(o, "into"), duplicates: numbers(o, "duplicates"), actor: h.actor(), opId: o["op-id"] }),
  },
  "review decide": {
    summary: "Record a verification, severity, triage or origin decision on a candidate, by candidate number.",
    options: {
      candidate: { type: "string" },
      kind: { type: "string" },
      label: { type: "string" },
      probability: { type: "string" },
      rationale: { type: "string" },
      "rationale-file": { type: "string" },
      "verifier-model": { type: "string" },
      "verifier-family": { type: "string" },
      head: { type: "string" },
    },
    run: (o, h) => {
      if (o.rationale != null && o["rationale-file"] != null) throw new UsageError("use --rationale or --rationale-file, not both");
      const p = Number(need(o, "probability"));
      return h.review().decide({
        candidate: number(o, "candidate"),
        kind: need(o, "kind"),
        label: need(o, "label"),
        probability: p,
        rationale: o["rationale-file"] != null ? readText(o["rationale-file"]).trim() : (o.rationale ?? null),
        verifier: { model: need(o, "verifier-model"), family: o["verifier-family"] ?? null },
        head: h.head(need(o, "head")),
        actor: h.actor(),
        opId: o["op-id"],
      });
    },
  },
  "review report": {
    summary: "Produce the report, once every finding has the decisions it needs.",
    options: {},
    run: (o, h) => h.review().report({ actor: h.actor(), opId: o["op-id"] }),
  },
  "review resolve": {
    summary: "Approve or reject an escalation. People only.",
    options: { escalation: { type: "string" }, decision: { type: "string" }, reason: { type: "string" } },
    run: (o, h) => h.review().resolveEscalation({ id: need(o, "escalation"), decision: need(o, "decision"), reason: need(o, "reason"), actor: h.actor(), opId: o["op-id"] }),
  },
  "review dispose": {
    summary: "Record what became of a reported finding, by finding number. A needs-judgment finding is a person's call.",
    // --note-file reads the note from a file, or stdin with -, so text copied
    // from a pull request never passes through a shell string.
    options: { finding: { type: "string" }, as: { type: "string" }, note: { type: "string" }, "note-file": { type: "string" } },
    run: (o, h) => {
      if (o.note != null && o["note-file"] != null) throw new UsageError("use --note or --note-file, not both");
      const note = o["note-file"] != null ? readText(o["note-file"]).trim() : (o.note ?? null);
      return h.review().dispose({ finding: number(o, "finding"), as: need(o, "as"), note, actor: h.actor(), opId: o["op-id"] });
    },
  },
  "review link": {
    summary: "Record the host's review thread that carries a finding, such as a pull request comment, by finding number.",
    options: { finding: { type: "string" }, thread: { type: "string" }, url: { type: "string" } },
    run: (o, h) => h.review().link({ finding: number(o, "finding"), thread: need(o, "thread"), url: o.url ?? null, actor: h.actor(), opId: o["op-id"] }),
  },
  "review classify": {
    summary: "Classify the change as a whole, such as deps-patch or feature. Evidence for the merge policy, never permission.",
    options: { category: { type: "string" }, probability: { type: "string" }, rationale: { type: "string" }, "classifier-model": { type: "string" }, "classifier-family": { type: "string" }, head: { type: "string" } },
    run: (o, h) =>
      h.review().classify({
        category: need(o, "category"),
        probability: Number(need(o, "probability")),
        rationale: o.rationale ?? null,
        classifier: { model: need(o, "classifier-model"), family: o["classifier-family"] ?? null },
        head: h.head(need(o, "head")),
        actor: h.actor(),
        opId: o["op-id"],
      }),
  },
  "eligibility check": {
    summary: "Decide whether the reviewed change may merge under the policy: eligible, blocked or escalate, with every reason. Never merges.",
    options: { pr: { type: "string" }, facts: { type: "string" }, target: { type: "string" } },
    readOnly: true,
    run: (o, h) => evaluateEligibility({ state: h.review().read(), facts: h.facts(o.facts) }),
  },
  "merge dry-run": {
    summary: "Decide eligibility, recheck it from fresh facts, and show what a merge would do. Never merges.",
    options: { pr: { type: "string" }, facts: { type: "string" }, "recheck-facts": { type: "string" }, target: { type: "string" } },
    readOnly: true,
    run: (o, h) => {
      const review = h.review();
      const eligibility = evaluateEligibility({ state: review.read(), facts: h.facts(o.facts) });
      return prepareMerge({
        eligibility,
        recheck: () => evaluateEligibility({ state: review.read(), facts: h.facts(o["recheck-facts"] ?? o.facts) }),
        executor: dryRunExecutor,
        repo: o.repo,
        number: o.pr ?? o.key,
      });
    },
  },
  "review next": {
    summary: "What the review needs next, and who it waits on.",
    options: {},
    readOnly: true,
    run: (_o, h) => next(h.review().read()),
  },
  "review status": {
    summary: "The full review state, with candidates and findings by number.",
    options: {},
    readOnly: true,
    run: (_o, h) => publicState(h.review().read()),
  },
  inbox: {
    summary: "Everything waiting on a person, across reviews.",
    options: {},
    readOnly: true,
    noRef: true,
    run: (o, h) => {
      const refs = listReviews(h.root()).filter((r) => !o.repo || r.repo === o.repo);
      // One review this build cannot read must not hide the others. It is
      // listed for a person instead.
      const items: { repo: string; key: string; round: null; code: string; ask: string }[] = [];
      const readable: Parameters<typeof inbox>[0] = [];
      for (const ref of refs) {
        try {
          readable.push({ ref, state: openReview(h.root(), ref).read() });
        } catch (thrown) {
          // A store or workflow error, or anything else reading threw.
          const e = thrown as { code?: string; message: string };
          items.push({ repo: ref.repo, key: ref.key, round: null, code: "unreadable", ask: `this review cannot be read (${e.code ?? "error"}): ${e.message.split("\n")[0]}` });
        }
      }
      return [...inbox(readable), ...items];
    },
  },
  "review workdir": {
    summary: "The review's work directory for scratch files, created if missing, with a lease that keeps gc away. --lease <id> renews a lease; --release ends it.",
    options: { lease: { type: "string" }, "lease-hours": { type: "string" }, pid: { type: "string" }, release: { type: "boolean" } },
    run: (o, h) => {
      const ref = { repo: need(o, "repo"), key: need(o, "key") };
      if (o.release) {
        if (o["lease-hours"] != null || o.pid != null) throw new UsageError("--release takes only --lease");
        return releaseWorkdir(h.root(), ref, { lease: need(o, "lease"), actor: h.actor() });
      }
      const hours = o["lease-hours"] == null ? DEFAULT_LEASE_MS / 3_600_000 : wholeNumber("lease-hours", o["lease-hours"], "hours");
      const pid = o.pid == null ? null : wholeNumber("pid", o.pid, "a process ID");
      return workdir(h.root(), ref, { actor: h.actor(), lease: o.lease ?? null, leaseMs: hours * 3_600_000, pid });
    },
  },
  workdirs: {
    summary: "Every review's work directory: in use, protected, in review, paused, done or idle, and whether gc may remove it.",
    options: { "idle-days": { type: "string" }, offline: { type: "boolean" } },
    readOnly: true,
    noRef: true,
    run: (o, h) => gcPlan(o, h),
  },
  gc: {
    summary: "Remove the work directories that are done or idle. A dry run unless --apply. Never removes one in use or with git work, or any review history.",
    options: { "idle-days": { type: "string" }, apply: { type: "boolean" }, offline: { type: "boolean" } },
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
    failure: (result) => {
      const out = result as GcOutput;
      const failed = out.applied ? out.items.filter((i) => i.status === "failed") : [];
      if (!failed.length) return null;
      return {
        code: "store/remove-failed",
        message: `${failed.length} work ${failed.length === 1 ? "directory" : "directories"} could not be removed`,
        // A failed item has one reason: the removal's error.
        reasons: failed.map((i) => ({ ...(i.reasons[0] as Failure["reasons"][number]), path: i.path })),
      };
    },
  },
  "policy check": {
    summary: "Validate a policy file, or show the trusted policy for a target ref.",
    options: { file: { type: "string" }, target: { type: "string" }, head: { type: "string" } },
    readOnly: true,
    noRef: true,
    run: (o, h) => {
      if (o.file) {
        const p = parsePolicy(readFileSync(o.file), { kind: "file", path: o.file });
        return { valid: true, version: p.version, warnings: p.warnings, policy: p.policy, effectiveDigest: p.effectiveDigest };
      }
      const t = trustedPolicy({ git: h.git(), targetRef: h.target(o.target), head: o.head ?? "HEAD", path: POLICY_FILE });
      return { valid: true, source: t.trusted.source, warnings: t.trusted.warnings, policy: t.trusted.policy, effectiveDigest: t.trusted.effectiveDigest, proposed: t.proposed, escalations: t.escalations };
    },
  },
};

const list = (s: string | undefined) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : []);

function need(o: Options, name: StringOption): string {
  const v = o[name];
  if (v == null || v === "") throw new UsageError(`--${name} is required`);
  return v;
}

// Candidates and findings are named by the numbers the harness shows: 1, 2,
// 3. An internal key such as F2 is refused, so it never becomes a habit.
function toNumber(name: string, s: string): number {
  if (/^[1-9][0-9]*$/.test(s)) return Number(s);
  if (/^F[0-9]+$/i.test(s)) throw new UsageError(`--${name} takes a number as the harness shows it, such as 2, not ${s}`);
  throw new UsageError(`--${name} takes a number from 1, got ${JSON.stringify(s)}`);
}
const number = (o: Options, name: StringOption) => toNumber(name, need(o, name));
function wholeNumber(name: string, s: string, what = "days"): number {
  if (/^[0-9]+$/.test(s)) return Number(s);
  throw new UsageError(`--${name} takes a whole number of ${what}, got ${JSON.stringify(s)}`);
}

function gcPlan(o: Options, h: Helpers) {
  const idleDays = o["idle-days"] == null ? DEFAULT_IDLE_DAYS : wholeNumber("idle-days", o["idle-days"]);
  const hostState = o.offline ? () => null : (ref: { repo: string; key: string }): HostState => pullState(ref);
  return planGc(h.root(), { idleDays, repo: o.repo ?? null, hostState, checkRepo: repoWorkState });
}
const numbers = (o: Options, name: StringOption) => list(need(o, name)).map((s) => toNumber(name, s));

// A file the caller named that cannot be read is a usage error, exit 2.
function readText(path: string): string {
  try {
    return path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    throw new UsageError(`${path}: cannot read (${err.code ?? err.message})`);
  }
}

// The caller's JSON, which whatever reads it checks.
function readJson(path: string): unknown {
  try {
    return JSON.parse(readText(path));
  } catch (e) {
    throw new UsageError(`${path}: not valid JSON (${(e as Error).message})`);
  }
}

// Something that can be written to, such as process.stdout.
interface Output {
  write(text: string): unknown;
  isTTY?: boolean;
}

type WorkdirOutput = ReturnType<typeof workdir> | ReturnType<typeof releaseWorkdir>;
const renderWorkdir = (out: WorkdirOutput) => ("path" in out ? `${out.path}\nlease ${out.lease.id} until ${out.lease.expiresAt}` : `${out.released ? "released" : "no such lease"} ${out.lease}`);

const isMutation = (r: unknown): r is MutateResult => r !== null && typeof r === "object" && "state" in r && "changed" in r;

function usage() {
  const lines = ["Usage: agent-review <command> [options]", "", "Commands:"];
  for (const [name, c] of Object.entries(COMMANDS)) lines.push(`  ${name.padEnd(18)} ${c.summary}`);
  lines.push("", "Common options: --repo owner/name --key <pr|branch> --actor human:<name>|agent:<runtime> --state <dir> --cwd <repo dir> --op-id <id>");
  lines.push("The actor can also come from AGENT_REVIEW_ACTOR. Every mutating command needs one.");
  lines.push("Output is JSON, or short text at a terminal. --json and --text choose explicitly.");
  return lines.join("\n");
}

export function main(argv: string[], { env = process.env, stdout = process.stdout, stderr = process.stderr }: { env?: NodeJS.ProcessEnv; stdout?: Output; stderr?: Output } = {}): number {
  const name = COMMANDS[`${argv[0]} ${argv[1]}`] ? `${argv[0]} ${argv[1]}` : (argv[0] ?? "");
  const cmd = COMMANDS[name];
  if (!cmd) {
    const help = !argv.length || ["-h", "--help", "help"].includes(name);
    (help ? stdout : stderr).write(`${usage()}\n`);
    return help ? 0 : 2;
  }
  const rest = argv.slice(name.split(" ").length);
  let textOut = false;
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: rest, options: { ...COMMON, ...cmd.options } as ParseArgsOptionsConfig, strict: true, allowPositionals: false });
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
    // parseArgs types the values by the options it was given, which depend on
    // the command; OptionSpecs names each option's type.
    const o = parsed.values as Options;
    if (o.help) {
      stdout.write(`agent-review ${name}: ${cmd.summary}\nOptions: ${Object.keys(cmd.options).map((k) => `--${k}`).join(" ") || "(none)"}\n`);
      return 0;
    }
    const cwd = o.cwd ?? process.cwd();
    let gitCache: GitAdapter | undefined;
    const h: Helpers = {
      root: () => o.state ?? cliStateRoot(env),
      git: () => (gitCache ??= gitAdapter(cwd)),
      head: (ref) => (/^[0-9a-f]{40}$/.test(ref) ? ref : h.git().resolveCommit(ref)),
      actor: () => {
        const a = o.actor ?? env.AGENT_REVIEW_ACTOR;
        if (!a) throw new UsageError("--actor is required: human:<name> or agent:<runtime> (or set AGENT_REVIEW_ACTOR)");
        return a;
      },
      // The target branch: --target, else the remote's default branch (such
      // as origin/main), else main.
      target: (flag) => flag ?? h.git().defaultTarget() ?? "main",
      review: () => {
        if (cmd.noRef) throw new Error("internal: command has no review");
        const ref = { repo: need(o, "repo"), key: need(o, "key") };
        const review = openReview(h.root(), ref);
        // A v1 ledger is imported on first read, while the review has no
        // events of its own. The v1 file is never changed.
        if (review.log.read().seq === 0) importLegacyV1(review.log, ref, legacyV1Path(h.root(), ref));
        return review;
      },
      // Facts for eligibility: from a file, or fresh from GitHub plus the
      // local repository. Read again on every call, so a recheck is real.
      facts: (file) => {
        // A file's facts are the caller's word, so they are marked as such
        // whatever the file says; only fetched facts are "github".
        // Eligibility counts every missing or odd fact against the change.
        if (file) return { ...(readJson(file) as Facts), source: "file" };
        if (!o.pr) throw new UsageError("give --pr <number> to read facts from GitHub, or --facts <file>");
        const host = githubFacts({ repo: need(o, "repo"), number: o.pr });
        const round = activeRound(h.review().read());
        if (!round) return { ...host, mergeBase: null, policyDigest: null, dependencyChanges: null };
        const git = h.git();
        let local;
        try {
          // The same ref the review was bound to, so the merge base and policy
          // are computed the same way; eligibility checks it against the host.
          local = localFacts({ git, round, targetRef: o.target ?? round.binding.target.ref, head: host.head });
        } catch (e) {
          throw new UsageError(`${(e as Error).message}. Fetch the pull request first: git fetch origin pull/${o.pr}/head`);
        }
        return { ...host, source: "github", localTarget: local.target, mergeBase: local.mergeBase, policyDigest: local.policyDigest, dependencyChanges: npmDependencyChanges(git, local.mergeBase, host.head) };
      },
    };
    if (o.json && o.text) throw new UsageError("use --json or --text, not both");
    textOut = o.text || (!o.json && Boolean(stdout.isTTY));
    const result = cmd.run(o, h);
    if (isMutation(result)) {
      const next_: Next = next(result.state);
      const out = { changed: result.changed, next: next_ };
      stdout.write(textOut ? `${result.changed ? "recorded" : "no change (already recorded)"}\n${renderNext(next_)}\n` : `${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    const out = result;
    if (textOut) {
      // Each of these commands returns what its renderer takes.
      const text =
        name === "review next" ? renderNext(out as Next)
        : name === "inbox" ? renderInbox(out as Parameters<typeof renderInbox>[0])
        : name === "eligibility check" ? renderEligibility(out as Eligibility)
        : name === "gc" ? renderGc(out as GcOutput)
        : name === "workdirs" ? renderWorkdirs(out as GcOutput)
        : name === "review workdir" ? renderWorkdir(out as WorkdirOutput)
        : JSON.stringify(out, null, 2);
      stdout.write(`${text}\n`);
    } else stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    const failure = cmd.failure?.(out);
    if (failure) {
      stderr.write(textOut ? `${renderError(failure)}\n` : `${JSON.stringify({ error: failure }, null, 2)}\n`);
      return 1;
    }
    return 0;
  } catch (thrown) {
    if (thrown instanceof UsageError) {
      stderr.write(`agent-review ${name}: ${thrown.message}\n`);
      return 2;
    }
    // A workflow, policy or store error has a code and its reasons; anything
    // else is reported by its message.
    const e = thrown as Refusal & { code?: unknown };
    if (typeof e.code === "string" && /^(workflow|policy|store)\//.test(e.code)) {
      stderr.write(textOut ? `${renderError(e)}\n` : `${JSON.stringify({ error: { code: e.code, message: e.message.split("\n")[0], reasons: e.reasons ?? e.errors ?? [] } }, null, 2)}\n`);
      return 1;
    }
    stderr.write(`agent-review ${name}: ${e.message}\n`);
    return 1;
  }
}
