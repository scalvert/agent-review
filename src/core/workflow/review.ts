// The review lifecycle. Each operation reads the review, checks every
// requirement, and appends its events only if nobody wrote in between
// (expectSeq). If someone did, it reads again and checks again. A refused
// step throws a WorkflowError listing every unmet requirement.
//
//   start -> reviewing -> verifying -> reported   (complete once no
//                                                 escalation is open)
//   a new head, merge base or policy  -> the round is invalidated, and the
//                                        next start opens a new round
//
// People and agents call the same operations. Only a person (an actor
// starting with "human:") can accept a coverage gap or resolve an
// escalation. Actors are declared by the caller, not verified.
import { digestOf } from '../digest.ts';
import type { GitAdapter } from '../git.ts';
import { matchPaths } from '../glob.ts';
import { isOneOf } from '../one-of.ts';
import { resolveDepth } from '../policy/depth.ts';
import { applyOverrides } from '../policy/overrides.ts';
import { CATEGORIES } from '../policy/defaults.ts';
import type { PolicyWarning } from '../policy/load.ts';
import { trustedPolicy } from '../policy/trust.ts';
import { CONFLICT, errorCode } from '../store/errors.ts';
import { openLog, type EventLog } from '../store/event-log.ts';
import type { ReviewReference } from '../store/paths.ts';
import {
  DECISION_KINDS,
  DISPOSITIONS,
  MODEL,
  RUNNER_KINDS,
  RUN_STATUSES,
  defaultFamily,
  type DecisionKind,
} from './kinds.ts';
import { FORBIDDEN, INVALID, REFUSED, STALE, WorkflowError, type Reason } from './errors.ts';
import { numberReport } from './numbers.ts';
import {
  REDUCER_VERSION,
  initialState,
  reduce,
  type Binding,
  type DecisionRecord,
  type DecisionRecordedData,
  type Finding,
  type FindingDetails,
  type Invalidation,
  type Report,
  type Resolution,
  type ReviewEvent,
  type ReviewEventInput,
  type ReviewState,
  type Round,
  type RunData,
  type Runner,
  type Slot,
} from './reducer.ts';

// Every operation takes its inputs from a caller, a person or an agent, and
// checks them itself, so the inputs it checks are unknown here. opId is
// optional.
/**
 * Who calls an operation, and the operation's ID.
 */
export interface Caller {
  actor?: unknown;
  opId?: unknown;
}

/**
 * What an operation returns: the state after it, whether it wrote anything,
 * and the sequence numbers of its events.
 */
export interface Mutation {
  state: ReviewState;
  changed: boolean;
  seqs?: number[];
}

/**
 * A model a caller names, with its family if the caller knows it.
 */
export interface ModelInput {
  model?: unknown;
  family?: string | null | undefined;
}

/**
 * A finding as a reviewer reports it. title is required; the policy's
 * evidence.finding says which other fields are.
 */
export interface FindingInput {
  title: string;
  file?: string | null | undefined;
  line?: number | null | undefined;
  precondition?: string | null | undefined;
  scenario?: string | null | undefined;
  evidence?: string | null | undefined;
  class?: string | null | undefined;
  instances?: { file: string; line?: number | null | undefined }[] | null | undefined;
  axiom?: string | null | undefined;
}

/**
 * What start takes.
 */
export interface StartInput extends Caller {
  git: GitAdapter;
  targetRef: string;
  head: string;
  lenses?: readonly unknown[] | undefined;
  depth?: string | null | undefined;
  overrides?: Record<string, unknown> | null | undefined;
  userDepth?: string | null | undefined;
  suggestedDepth?: string | undefined;
  pastCap?: boolean | undefined;
  // Told of each warning about the legacy policy file.
  warn?: ((warning: PolicyWarning) => void) | undefined;
}

/**
 * What recordRun takes.
 */
export interface RecordRunInput extends Caller {
  slot: unknown;
  status: unknown;
  model?: unknown;
  family?: string | null | undefined;
  runner?: unknown;
  inputsDigest?: string | null | undefined;
  /**
   * A list of FindingInput, checked against the policy.
   */
  findings?: unknown;
  reason?: unknown;
  head: unknown;
}

/**
 * What acceptGap takes.
 */
export interface AcceptGapInput extends Caller {
  slot: unknown;
  reason: unknown;
}

/**
 * What decide takes.
 */
export interface DecideInput extends Caller {
  candidate: unknown;
  kind: unknown;
  label: unknown;
  probability: unknown;
  rationale?: string | null | undefined;
  verifier: ModelInput | null | undefined;
  head: unknown;
}

/**
 * What merge takes: candidate numbers.
 */
export interface MergeInput extends Caller {
  into: unknown;
  duplicates: unknown;
}

/**
 * What resolveEscalation takes.
 */
export interface ResolveEscalationInput extends Caller {
  id: unknown;
  decision: unknown;
  reason: unknown;
}

/**
 * What dispose takes: a finding number.
 */
export interface DisposeInput extends Caller {
  finding: unknown;
  as: unknown;
  note?: string | null | undefined;
}

/**
 * What classify takes.
 */
export interface ClassifyInput extends Caller {
  category: unknown;
  probability: unknown;
  rationale?: string | null | undefined;
  classifier: ModelInput | null | undefined;
  head: unknown;
}

/**
 * What link takes: a finding number.
 */
export interface LinkInput extends Caller {
  finding: unknown;
  thread: unknown;
  url?: unknown;
}

/**
 * A disputed finding the report escalates, by internal key.
 */
export interface PlannedEscalation {
  finding: string;
  code: string;
  verdicts: string;
}

/**
 * What blocks a round's report, and which findings it reports, drops and escalates.
 */
export interface ReportPlan {
  missing: Reason[];
  reported: string[];
  dropped: string[];
  escalate: PlannedEscalation[];
}

/**
 * An open review: its operations, its read function and its log.
 */
export interface Review {
  log: EventLog<ReviewState, ReviewEvent>;
  read: () => ReviewState;
  start: (input: StartInput) => Mutation;
  recordRun: (input: RecordRunInput) => Mutation;
  acceptGap: (input: AcceptGapInput) => Mutation;
  advance: (input: Caller) => Mutation;
  decide: (input: DecideInput) => Mutation;
  merge: (input: MergeInput) => Mutation;
  report: (input: Caller) => Mutation;
  resolveEscalation: (input: ResolveEscalationInput) => Mutation;
  dispose: (input: DisposeInput) => Mutation;
  classify: (input: ClassifyInput) => Mutation;
  link: (input: LinkInput) => Mutation;
  coverageReasons: (r: Round) => Reason[];
  reportPlan: (state: ReviewState, r: Round) => ReportPlan;
}

const MAX_ATTEMPTS = 8;
// Dispositions that say a finding is not a problem.
const CLEARING = new Set(['wrong', 'intended', 'not-worth-it']);
const ACTOR = /^(human|agent):[^\s]/;

const reason = (code: string, message: string, extra: Record<string, unknown> = {}): Reason => ({
  code,
  message,
  ...extra,
});

/**
 * Refuses a step whose requirements are not met.
 * @param message What was refused.
 * @param reasons Every unmet requirement.
 */
function refuse(message: string, reasons: Reason[]): never {
  throw new WorkflowError(REFUSED, message, reasons);
}

/**
 * Refuses malformed input.
 * @param message What is wrong with it.
 */
function invalid(message: string): never {
  throw new WorkflowError(INVALID, message);
}

/**
 * Checks that an actor says whether it is a person or an agent.
 * @param actor The declared actor.
 * @param options Whether only a person may do this.
 * @param options.human Whether only a person may do this.
 */
function checkActor(actor: unknown, { human = false } = {}): asserts actor is string {
  if (typeof actor !== 'string' || !ACTOR.test(actor))
    invalid(`actor must be human:<name> or agent:<runtime>, got ${JSON.stringify(actor)}`);
  if (human && !actor.startsWith('human:'))
    throw new WorkflowError(FORBIDDEN, `only a person can do this; ${actor} is not human:<name>`);
}

/**
 * Checks that a model ID has the provider/model form.
 * @param model The model ID.
 * @param what What the model is, for the message.
 */
function checkModel(model: unknown, what: string): asserts model is string {
  if (typeof model !== 'string' || !MODEL.test(model))
    invalid(
      `${what} must be provider/model, such as anthropic/opus, or gateway/provider/model, got ${JSON.stringify(model)}`
    );
}

/**
 * Checks a candidate or finding number. Findings are named by number: a
 * candidate number before the report, a finding number after it (see
 * numbers.ts). Never by internal key.
 * @param n The number.
 * @param what What the number names, for the message.
 */
function checkNumber(n: unknown, what: string): asserts n is number {
  // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly refuse huge numbers that are checked against the review today
  if (!Number.isInteger(n) || (n as number) < 1)
    invalid(`${what} must be a number from 1, as the harness shows it, got ${JSON.stringify(n)}`);
}

/**
 * v1 rounds that count toward the round cap: one per head v1 reviewed.
 * @param state The review state.
 * @returns How many imported v1 rounds count.
 */
export const legacyRounds = (state: Pick<ReviewState, 'legacy'>): number =>
  state.legacy.reduce((n, l) => n + (l.reviews ?? l.rounds ?? 0), 0);

const candidatesIn = (state: ReviewState, r: Round): Finding[] =>
  state.findings.filter((f) => f.round === r.round);
const numbered = (state: ReviewState): (number | null)[] =>
  state.findings.filter((f) => f.number !== null).map((f) => f.number);
// A finding instance: a file, and optionally a line in it.
const isPlace = (x: unknown): boolean => {
  const p = x as { file?: unknown; line?: unknown } | null | undefined;
  return Boolean(
    p &&
    typeof p === 'object' &&
    typeof p.file === 'string' &&
    p.file.trim().length > 0 &&
    // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly refuse huge line numbers that are accepted today
    (p.line == null || (Number.isInteger(p.line) && (p.line as number) > 0))
  );
};
const listOf = (ns: readonly unknown[]): string => (ns.length > 0 ? ns.join(', ') : 'none');

/**
 * The finding with a candidate number in a round; refused if there is none.
 * @param state The review state.
 * @param r The round.
 * @param n The candidate number.
 * @returns The finding.
 */
function candidateOf(state: ReviewState, r: Round, n: number): Finding {
  const candidates = candidatesIn(state, r);
  const f = candidates.find((x) => x.candidate === n);
  if (!f) {
    const known = listOf(candidates.map((x) => x.candidate));
    refuse(`no candidate ${n} in round ${r.round}`, [
      reason('unknown-candidate', `candidates in round ${r.round}: ${known}`, { candidate: n }),
    ]);
  }
  return f;
}

/**
 * The finding with a report number; refused if there is none.
 * @param state The review state.
 * @param n The finding number.
 * @returns The finding.
 */
function findingOf(state: ReviewState, n: number): Finding {
  const f = state.findings.find((x) => x.number === n);
  if (!f) {
    const known = listOf(numbered(state));
    refuse(`no finding ${n}`, [
      reason('unknown-finding', `findings in this review: ${known}`, { finding: n }),
    ]);
  }
  return f;
}

/**
 * The review's active round.
 * @param state The review state.
 * @returns The active round, or null before the first.
 */
export const activeRound = (state: Pick<ReviewState, 'round' | 'rounds'>): Round | null =>
  // The active round's number names a round the review started.
  state.round ? (state.rounds[state.round] as Round) : null;

/**
 * Whether a value is a string that parses as an https URL with a host, and
 * has no whitespace.
 * @param url The value.
 * @returns True for such a URL.
 */
function isHttpsUrl(url: unknown): url is string {
  if (typeof url !== 'string' || /\s/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * The active round, if it is in one of the given statuses; refused if not.
 * @param state The review state.
 * @param options The statuses the step needs.
 * @param options.statuses The statuses the step needs.
 * @returns The round.
 */
function liveRound(state: ReviewState, { statuses }: { statuses: string[] }): Round {
  const r = activeRound(state);
  if (!r) refuse('no review has started', [reason('not-started', 'start a review first')]);
  if (r.status === 'invalidated')
    refuse(`round ${r.round} is invalidated`, [
      reason(
        'invalidated',
        // An invalidated round records why.
        `round ${r.round} was invalidated (${(r.invalidated as Invalidation).reason}); start a new round`
      ),
    ]);
  if (!statuses.includes(r.status))
    refuse(`round ${r.round} is ${r.status}`, [
      reason(
        'wrong-state',
        `this step needs the review to be ${statuses.join(' or ')}, but it is ${r.status}`
      ),
    ]);
  return r;
}

/**
 * Checks that the caller worked on the head the round is bound to.
 * @param r The round.
 * @param head The head the caller worked on.
 */
function checkHead(r: Round, head: unknown): void {
  if (head !== r.binding.head) {
    throw new WorkflowError(
      STALE,
      `this review is bound to ${r.binding.head}, but the caller worked on ${JSON.stringify(head)}`,
      [
        reason(
          'stale-head',
          `review ${r.binding.head.slice(0, 12)}; if the change has new commits, start again to open a new round`
        ),
      ]
    );
  }
}

/**
 * What still blocks moving from reviewing to verifying.
 * @param r The round.
 * @returns One reason per unmet requirement.
 */
function coverageReasons(r: Round): Reason[] {
  const out: Reason[] = [];
  const ok = Object.values(r.runs).filter((x) => x.status === 'ok');
  for (const s of r.plan.slots) {
    const run = r.runs[s.id];
    if (run?.status === 'ok' || Object.hasOwn(r.gaps, s.id)) continue;
    if (run)
      out.push(
        reason(
          `run-${run.status}`,
          `slot ${s.id} (${s.lens}) ${run.status}: ${run.reason}; retry it, or a person accepts the gap`,
          { slot: s.id }
        )
      );
    else out.push(reason('run-missing', `slot ${s.id} (${s.lens}) has not run`, { slot: s.id }));
  }
  const requirements = r.plan.requirements;
  if (ok.length < requirements.minReviewers)
    out.push(
      reason(
        'too-few-reviewers',
        `${ok.length} successful reviewer runs; the policy needs ${requirements.minReviewers}`,
        { have: ok.length, need: requirements.minReviewers }
      )
    );
  const families = [...new Set(ok.map((x) => x.family))];
  if (families.length < requirements.minFamilies) {
    out.push(
      reason(
        'too-few-families',
        `reviewers came from ${families.length} model famil${families.length === 1 ? 'y' : 'ies'} (${families.join(', ') || 'none'}); the policy needs ${requirements.minFamilies}`,
        { have: families, need: requirements.minFamilies }
      )
    );
  }
  return out;
}

/**
 * Which findings the report includes, and what is still missing.
 * @param state The review state.
 * @param r The round.
 * @returns What blocks the report, and which findings it reports, drops and escalates.
 */
function reportPlan(state: ReviewState, r: Round): ReportPlan {
  const policy = r.policy.resolved;
  const missing: Reason[] = [];
  const reported: string[] = [];
  const dropped: string[] = [];
  const escalate: PlannedEscalation[] = [];
  for (const f of state.findings) {
    if (f.round !== r.round || f.duplicateOf) continue;
    const v = f.decisions['finding-verification'] ?? [];
    const c = { candidate: f.candidate };
    if (v.length === 0) {
      missing.push(reason('unverified', `candidate ${f.candidate} has no verification`, c));
      continue;
    }
    const labels = new Set(v.map((x) => x.label));
    if (labels.size > 1) {
      // A person settles the dispute, so the finding needs its severity,
      // origin and triage first: if they say it is real, those decide what
      // it blocks and who acts on it, and no decision can be recorded once
      // the round is reported.
      if (!f.decisions['finding-severity']?.length)
        missing.push(
          reason(
            'no-severity',
            `candidate ${f.candidate} is disputed and has no severity; rate it so a person can settle it`,
            c
          )
        );
      if (!f.decisions['finding-origin']?.length)
        missing.push(
          reason('no-origin', `candidate ${f.candidate} is disputed and has no origin`, c)
        );
      if (!f.decisions['finding-triage']?.length)
        missing.push(
          reason('no-triage', `candidate ${f.candidate} is disputed and has no triage`, c)
        );
      escalate.push({
        finding: f.id,
        code: 'verifiers-disagree',
        verdicts: v.map((x) => `${x.verifier.model}: ${x.label}`).join(', '),
      });
      continue;
    }
    const isConfirmed =
      labels.has('confirmed') &&
      Math.min(...v.map((x) => x.probability)) >= policy.thresholds.report;
    if (!isConfirmed) {
      dropped.push(f.id);
      continue;
    }
    const sev = f.decisions['finding-severity']?.at(-1)?.label;
    if (!sev)
      missing.push(
        reason('no-severity', `candidate ${f.candidate} is confirmed but has no severity`, c)
      );
    if (!f.decisions['finding-origin']?.length)
      missing.push(
        reason('no-origin', `candidate ${f.candidate} is confirmed but has no origin`, c)
      );
    // Triage decides who acts on the finding after the report, and no
    // decision can be recorded once the round is reported.
    if (!f.decisions['finding-triage']?.length)
      missing.push(
        reason('no-triage', `candidate ${f.candidate} is confirmed but has no triage`, c)
      );
    if (
      sev === 'blocker' &&
      policy.independence.secondVerifierForBlockers &&
      new Set(v.map((x) => x.verifier.model)).size < 2
    ) {
      missing.push(
        reason(
          'second-verifier',
          `candidate ${f.candidate} is a blocker; the policy needs a second verifier from a different model`,
          c
        )
      );
    }
    reported.push(f.id);
  }
  return { missing, reported, dropped, escalate };
}

/**
 * Opens a review: its state, and the operations that move it on.
 * @param root The state root.
 * @param reference The review's repository and key.
 * @param options How to tell a model's family from its ID.
 * @param options.familyOf How to tell a model's family from its ID.
 * @returns The review's operations, its read function and its log.
 */
export function openReview(
  root: string,
  reference: ReviewReference,
  { familyOf = defaultFamily }: { familyOf?: ((model: string) => string) | undefined } = {}
): Review {
  const log = openLog<ReviewState, ReviewEvent>(root, reference, {
    reducer: reduce,
    initial: initialState(),
    reducerVersion: REDUCER_VERSION,
  });
  // The log has a reducer, so every read and append has a state.
  const stateOf = (state: ReviewState | undefined): ReviewState => state as ReviewState;

  /**
   * Read, decide, append if nothing moved; otherwise read and decide again.
   * @param decideEvents Checks the state and returns the events to append.
   * @param options The operation's ID, if it has one.
   * @param options.opId The operation's ID, if it has one.
   * @returns The state after, whether anything was written, and the events' sequence numbers.
   */
  function mutate(
    decideEvents: (state: ReviewState) => ReviewEventInput[],
    { opId }: { opId?: unknown } = {}
  ): Mutation {
    for (let attempt = 1; ; attempt++) {
      const { seq, state, events: logged } = log.read();
      // An operation ID names one operation. If it already ran, return its
      // result, before any state check: the review may have moved on since,
      // and a retry of a step that succeeded must not be refused.
      if (opId !== undefined) {
        const done = logged.filter((event) => event.op.id === opId);
        if (done.length > 0)
          return { state: stateOf(state), changed: false, seqs: done.map((event) => event.seq) };
      }
      const events = decideEvents(structuredClone(stateOf(state)));
      if (events.length === 0) return { state: stateOf(state), changed: false };
      try {
        // append checks the operation ID itself.
        const r = log.append(events, { expectSeq: seq, opId: opId as string | undefined });
        return { state: stateOf(r.state), changed: !r.duplicate, seqs: r.seqs };
      } catch (error) {
        if (errorCode(error) !== CONFLICT || attempt >= MAX_ATTEMPTS) throw error;
      }
    }
  }

  const read = (): ReviewState => stateOf(log.read().state);

  /**
   * Bind a round to the exact revisions and policy, or confirm the bound
   * one. Idempotent: the same inputs return the existing round.
   * @param input A git adapter, the target and head, extra lenses, depth and policy overrides, and whether a person goes past the round cap.
   * @param input.git A git adapter.
   * @param input.targetRef The target branch.
   * @param input.head The head to review.
   * @param input.lenses Lenses to run besides the required ones.
   * @param input.depth The --depth flag.
   * @param input.overrides Policy overrides, which may only make the review stricter.
   * @param input.userDepth The user's default depth.
   * @param input.suggestedDepth The diff's suggested depth.
   * @param input.pastCap Whether a person goes past the round cap.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @param input.warn Told of each warning about the legacy policy file.
   * @returns The result.
   */
  function start({
    git,
    targetRef,
    head,
    lenses = [],
    depth: depthFlag = null,
    overrides = null,
    userDepth = null,
    suggestedDepth = 'standard',
    pastCap = false,
    actor,
    opId,
    warn,
  }: StartInput): Mutation {
    checkActor(actor);
    const tp = trustedPolicy({ git, targetRef, head, warn });
    const resolved = applyOverrides(tp.trusted, overrides ?? {}, { source: 'overrides' });
    const policy = resolved.policy;
    const mergeBase = git.mergeBase(tp.target.commit, tp.head);
    const changedPaths = git.changedPaths(mergeBase, tp.head);
    const depth = resolveDepth(policy, {
      flag: depthFlag,
      user: userDepth,
      suggested: suggestedDepth,
      changedPaths,
    });
    for (const l of lenses)
      if (typeof l !== 'string' || !/^[a-z][a-z0-9-]*$/.test(l))
        invalid(`lens names are lowercase words, got ${JSON.stringify(l)}`);
    // Each lens was checked above.
    const extraLenses = lenses as readonly string[];

    const names = [...new Set([...policy.review.requiredLenses, ...extraLenses])];
    const slots: Slot[] = names.map((lens) => ({ id: lens, lens }));
    // Enough slots for both minimums: each family needs at least one run.
    const need = Math.max(policy.review.minReviewers, policy.independence.minFamilies);
    // The extra slots repeat the first lens. (With no lens at all there is
    // none, and the type does not say so; that has always been the case.)
    for (let index = 2; slots.length < need; index++)
      slots.push({ id: `${names[0]}-${index}`, lens: names[0] as string });

    const binding: Binding = {
      target: tp.target,
      head: tp.head,
      mergeBase,
      policyDigest: resolved.effectiveDigest,
      policySourceDigest: tp.trusted.source.digest,
    };

    return mutate(
      (state) => {
        const r = activeRound(state);
        const events: ReviewEventInput[] = [];
        if (r && r.status !== 'invalidated') {
          const keys = ['head', 'mergeBase', 'policyDigest'] as const;
          const changed: string[] = keys.filter((k) => r.binding[k] !== binding[k]);
          // The target moving with the same merge base and policy leaves the
          // evidence valid; eligibility is recomputed at decision time.
          if (changed.length === 0) return [];
          events.push({
            type: 'review.invalidated',
            actor,
            data: { round: r.round, reason: `${changed.join(', ')} changed`, changed },
          });
        }
        const round = state.round + 1;
        // Rounds so far, counting v1 rounds this review was imported with. The
        // cap is on reviews of new code: a restart at the same head, because
        // the target's policy or the merge base moved, is not one, and neither
        // is a v1 retry at a head v1 had already reviewed.
        const prior = state.round + legacyRounds(state);
        const cap = policy.review.maxRounds;
        const isNewCode = !r || r.binding.head !== binding.head;
        if (isNewCode && prior >= cap) {
          if (!pastCap) {
            refuse(`this change has had ${prior} review rounds; the policy allows ${cap}`, [
              reason(
                'round-cap',
                `later rounds mostly find older problems, not new ones; consider stepping back from the approach. A person can start another round with --past-cap`,
                { rounds: prior, cap }
              ),
            ]);
          }
          checkActor(actor, { human: true });
        }
        events.push({
          type: 'review.started',
          actor,
          data: {
            round,
            binding,
            policy: {
              source: tp.trusted.source,
              effectiveDigest: resolved.effectiveDigest,
              overrides: resolved.overrides,
              warnings: tp.trusted.warnings,
              resolved: policy,
            },
            depth,
            pastCap: isNewCode && prior >= cap,
            plan: {
              slots,
              requirements: {
                minReviewers: policy.review.minReviewers,
                minFamilies: policy.independence.minFamilies,
                requiredLenses: policy.review.requiredLenses,
              },
            },
            changedPaths: changedPaths.length,
          },
        });
        let n = state.escalations.length;
        for (const x of tp.escalations)
          events.push({
            type: 'escalation.raised',
            actor: 'agent:harness',
            data: { id: `E${++n}`, round, code: x.code, message: x.message, path: x.path },
          });
        const hits = matchPaths(changedPaths, policy.escalation.paths).filter(
          (h) => h.path !== tp.proposed?.path
        );
        const hitPaths = new Set(hits.map((h) => h.path));
        for (const path of hitPaths) {
          // Each path in hitPaths came from a hit.
          const glob = (hits.find((h) => h.path === path) as { glob: string }).glob;
          events.push({
            type: 'escalation.raised',
            actor: 'agent:harness',
            data: {
              id: `E${++n}`,
              round,
              code: 'escalation-path',
              message: `${path} matches escalation.paths ${glob}; a person must review it`,
              path,
            },
          });
        }
        return events;
      },
      { opId }
    );
  }

  /**
   * Record one reviewer slot's run, and the findings it made.
   * @param input The slot, how the run ended, the model and runner, its findings or the reason it failed, and the head it reviewed.
   * @param input.slot The slot that ran.
   * @param input.status How the run ended: ok, failed or skipped.
   * @param input.model The model, as provider/model.
   * @param input.family The model's family, when the caller knows it.
   * @param input.runner What ran the model: executed or attested.
   * @param input.inputsDigest The digest of what the model was given.
   * @param input.findings The findings an ok run made.
   * @param input.reason Why a run that is not ok did not succeed.
   * @param input.head The head the run reviewed.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function recordRun({
    slot,
    status,
    model = null,
    family = null,
    runner = { kind: 'attested', name: 'unknown' },
    inputsDigest = null,
    findings = [],
    reason: why = null,
    head,
    actor,
    opId,
  }: RecordRunInput): Mutation {
    checkActor(actor);
    if (!isOneOf(RUN_STATUSES, status))
      invalid(`status must be one of ${RUN_STATUSES.join(', ')}, got ${JSON.stringify(status)}`);
    if (!isOneOf(RUNNER_KINDS, (runner as { kind?: unknown } | null | undefined)?.kind))
      invalid(`runner.kind must be one of ${RUNNER_KINDS.join(', ')}`);
    if (status === 'ok') checkModel(model, 'model');
    else if (typeof why !== 'string' || !why.trim()) invalid(`a ${status} run needs a reason`);
    // findings is checked to be a list just below; a value without a length
    // is not one, and fails there.
    if (status !== 'ok' && (findings as { length: number }).length > 0)
      invalid(`a ${status} run cannot have findings`);
    if (!Array.isArray(findings)) invalid('findings must be a list');
    const list: unknown[] = findings;
    // A sparse list has holes that forEach skips and JSON cannot hold.
    if (Object.keys(list).length !== list.length) invalid('findings must not have empty slots');
    // The model is checked for an ok run; a run that is not ok stores the
    // model and reason the caller gave.
    const runModel = model as string | null;
    const runReason = why as string | null;
    const runRunner = runner as Runner;

    return mutate(
      (state) => {
        const r = liveRound(state, { statuses: ['reviewing'] });
        checkHead(r, head);
        const planned = r.plan.slots.find((s) => s.id === slot);
        if (!planned)
          refuse(`no slot ${JSON.stringify(slot)}`, [
            reason(
              'unknown-slot',
              `slots in this round: ${r.plan.slots.map((s) => s.id).join(', ')}`
            ),
          ]);
        // The slot is the planned one, so it is a string.
        const slotId = planned.id;
        const fam = status === 'ok' ? (family ?? familyOf(runModel as string)) : null;
        const record: RunData = {
          round: r.round,
          slot: slotId,
          lens: planned.lens,
          status,
          model: runModel,
          family: fam,
          runner: runRunner,
          inputsDigest,
          reason: runReason,
          findings: list.length,
          findingsDigest: digestOf(list),
        };
        const prior = r.runs[slotId];
        if (prior?.status === 'ok') {
          const isSame =
            prior.model === model &&
            prior.findingsDigest === record.findingsDigest &&
            prior.inputsDigest === inputsDigest;
          if (isSame) return [];
          refuse(`slot ${slotId} already has a successful run`, [
            reason(
              'slot-done',
              `slot ${slotId} was recorded ok by ${prior.model}; a different result for the same slot is not accepted`
            ),
          ]);
        }

        const required = r.policy.resolved.evidence.finding;
        const problems: Reason[] = [];
        for (const [index, item] of list.entries()) {
          if (!item || typeof item !== 'object') {
            problems.push(reason('finding-shape', `finding ${index + 1} must be an object`));
            continue;
          }
          // Any fields at all: each one that matters is checked below.
          const f = item as Record<string, unknown>;
          if (typeof f.title !== 'string' || !f.title.trim())
            problems.push(
              reason('finding-field', `finding ${index + 1}: title is required`, {
                index,
                field: 'title',
              })
            );
          for (const k of required) {
            const v = f[k];
            const isOk =
              k === 'line'
                ? // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly refuse huge line numbers that are accepted today
                  Number.isInteger(v) && (v as number) > 0
                : typeof v === 'string' && v.trim().length > 0;
            if (!isOk)
              problems.push(
                reason(
                  'finding-field',
                  `finding ${index + 1}: ${k} is required by policy evidence.finding`,
                  { index, field: k }
                )
              );
          }
          // Optional fields that reports and history use. Checked when present.
          const bad = (field: string, why: string): void => {
            problems.push(
              reason('finding-field', `finding ${index + 1}: ${field} ${why}`, { index, field })
            );
          };
          if (
            f.class != null &&
            !(typeof f.class === 'string' && /^[a-z][a-z0-9-]*$/.test(f.class))
          )
            bad('class', 'must be a kebab-case name, such as missing-await');
          if (f.axiom != null && !(typeof f.axiom === 'string' && f.axiom.trim()))
            bad('axiom', 'must be a nonempty string');
          // Spreading turns holes into undefined, so a sparse list fails here.
          if (
            f.instances != null &&
            !(Array.isArray(f.instances) && [...f.instances].every((x) => isPlace(x)))
          ) {
            bad('instances', 'must be a list of { file, line }');
          }
        }
        if (problems.length > 0) refuse('findings are missing required evidence', problems);
        // Every finding has a title and the evidence the policy requires. The
        // optional fields it does not require are stored as the caller gave them.
        const reported = list as FindingInput[];

        // The run, then each finding it made.
        const events: ReviewEventInput[] = [{ type: 'run.recorded', actor, data: record }];
        let n = state.findings.length;
        let candidate = candidatesIn(state, r).length;
        for (const f of reported) {
          const finding: FindingDetails = {
            title: f.title,
            file: f.file ?? null,
            line: f.line ?? null,
            precondition: f.precondition ?? null,
            scenario: f.scenario ?? null,
            evidence: f.evidence ?? null,
            class: f.class ?? null,
            instances: (f.instances ?? []).map((x) => ({ file: x.file, line: x.line ?? null })),
            axiom: f.axiom ?? null,
            lens: planned.lens,
          };
          events.push({
            type: 'finding.added',
            actor,
            data: {
              round: r.round,
              id: `F${++n}`,
              candidate: ++candidate,
              // Only an ok run has findings, so it has a model and family.
              author: { slot: slotId, model: runModel as string, family: fam as string },
              finding,
            },
          });
        }
        return events;
      },
      { opId }
    );
  }

  /**
   * A person accepts that a slot has no successful run.
   * @param input The slot and why the gap is acceptable.
   * @param input.slot The slot without a successful run.
   * @param input.reason Why the gap is acceptable.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function acceptGap({ slot, reason: why, actor, opId }: AcceptGapInput): Mutation {
    checkActor(actor, { human: true });
    if (typeof why !== 'string' || !why.trim()) invalid('accepting a gap needs a reason');
    return mutate(
      (state) => {
        const r = liveRound(state, { statuses: ['reviewing'] });
        if (r.plan.slots.every((s) => s.id !== slot))
          refuse(`no slot ${JSON.stringify(slot)}`, [
            reason('unknown-slot', `slots: ${r.plan.slots.map((s) => s.id).join(', ')}`),
          ]);
        // The slot is a planned one, so it is a string.
        const slotId = slot as string;
        if (r.runs[slotId]?.status === 'ok')
          refuse(`slot ${slotId} ran successfully`, [
            reason('no-gap', `slot ${slotId} has no gap to accept`),
          ]);
        if (Object.hasOwn(r.gaps, slotId)) return [];
        return [
          { type: 'gap.accepted', actor, data: { round: r.round, slot: slotId, reason: why } },
        ];
      },
      { opId }
    );
  }

  /**
   * Move the round from reviewing to verifying, once the panel is complete.
   * @param input The caller.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function advance({ actor, opId }: Caller): Mutation {
    checkActor(actor);
    return mutate(
      (state) => {
        const r = liveRound(state, { statuses: ['reviewing'] });
        const reasons = coverageReasons(r);
        if (reasons.length > 0) refuse('the panel is not complete', reasons);
        return [{ type: 'review.advanced', actor, data: { round: r.round, to: 'verifying' } }];
      },
      { opId }
    );
  }

  /**
   * Record a verifier's decision on a candidate: whether it is real, or its
   * severity, origin or triage.
   * @param input The candidate, the kind of decision and its label, the verifier's confidence and rationale, the verifier, and the head.
   * @param input.candidate The candidate number.
   * @param input.kind The kind of decision, such as finding-severity.
   * @param input.label The decision, one of the labels its kind allows.
   * @param input.probability The verifier's confidence, from 0 to 1.
   * @param input.rationale Why.
   * @param input.verifier The model that decided, and its family.
   * @param input.head The head the caller worked on.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function decide({
    candidate,
    kind: kindInput,
    label: labelInput,
    probability,
    rationale = null,
    verifier: verifierInput,
    head,
    actor,
    opId,
  }: DecideInput): Mutation {
    checkActor(actor);
    checkNumber(candidate, 'candidate');
    if (!Object.hasOwn(DECISION_KINDS, kindInput as PropertyKey))
      invalid(
        `kind must be one of ${Object.keys(DECISION_KINDS).join(', ')}, got ${JSON.stringify(kindInput)}`
      );
    const kind = kindInput as DecisionKind;
    if (!isOneOf<string>(DECISION_KINDS[kind], labelInput))
      invalid(
        `${kind} label must be one of ${DECISION_KINDS[kind].join(', ')}, got ${JSON.stringify(labelInput)}`
      );
    const label = labelInput;
    if (typeof probability !== 'number' || !(probability >= 0 && probability <= 1))
      invalid(`probability must be from 0 to 1, got ${JSON.stringify(probability)}`);
    checkModel(verifierInput?.model, 'verifier.model');
    // checkModel has found a model in it, so the verifier is an object.
    const verifier = verifierInput as ModelInput & { model: string };

    return mutate(
      (state) => {
        const r = liveRound(state, { statuses: ['verifying'] });
        checkHead(r, head);
        const f = candidateOf(state, r, candidate);
        const finding = f.id;
        if (f.duplicateOf) {
          const into = (state.findings.find((x) => x.id === f.duplicateOf) as Finding).candidate;
          refuse(`candidate ${candidate} is a duplicate`, [
            reason(
              'duplicate',
              `candidate ${candidate} was merged into candidate ${into}; decide on ${into}`,
              { candidate, into }
            ),
          ]);
        }
        const policy = r.policy.resolved;
        const problems: Reason[] = [];
        if (
          policy.evidence.decision.includes('rationale') &&
          !(typeof rationale === 'string' && rationale.trim())
        ) {
          problems.push(
            reason('decision-field', 'rationale is required by policy evidence.decision')
          );
        }
        const fam = verifier.family ?? familyOf(verifier.model);
        const decision: DecisionRecordedData = {
          round: r.round,
          finding,
          kind,
          label,
          probability,
          rationale,
          verifier: { model: verifier.model, family: fam },
        };
        const earlier = f.decisions[kind] ?? [];
        const same = (x: DecisionRecord | undefined) =>
          x &&
          x.verifier.model === verifier.model &&
          x.label === label &&
          x.probability === probability &&
          x.rationale === rationale;
        // A repeat is a no-op only if it matches what stands now. For
        // verification that is this verifier's own answer; for the other kinds
        // it is the latest decision, so changing a label and changing it back
        // is recorded, not dropped.
        if (kind === 'finding-verification' ? earlier.some((x) => same(x)) : same(earlier.at(-1)))
          return [];
        // Every judgment about a finding, not only verification, comes from a
        // model independent of its author. Otherwise the author could rate its
        // own finding a nit, or triage away a judgment call.
        const independence = policy.independence.verifier;
        if (verifier.model === f.author.model) {
          problems.push(
            reason(
              'verifier-not-independent',
              `${verifier.model} wrote this finding; a different model must make the ${kind} decision`,
              { author: f.author, verifier: decision.verifier }
            )
          );
        } else if (independence === 'family' && fam === f.author.family) {
          problems.push(
            reason(
              'verifier-not-independent',
              `${verifier.model} is in the author's family (${fam}); the policy needs a model from another family for the ${kind} decision`,
              { author: f.author, verifier: decision.verifier }
            )
          );
        }
        if (
          kind === 'finding-verification' &&
          earlier.some((x) => x.verifier.model === verifier.model)
        ) {
          problems.push(
            reason(
              'verifier-repeated',
              `${verifier.model} already verified candidate ${candidate}; a second verification needs a different model`
            )
          );
        }
        if (problems.length > 0)
          refuse(`the ${kind} decision on candidate ${candidate} was not recorded`, problems);
        return [{ type: 'decision.recorded', actor, data: decision }];
      },
      { opId }
    );
  }

  /**
   * Mark candidates as duplicates of a primary candidate, by candidate number.
   * @param input The primary candidate and its duplicates.
   * @param input.into The primary candidate number.
   * @param input.duplicates The duplicates' candidate numbers.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function merge({ into, duplicates: duplicatesInput, actor, opId }: MergeInput): Mutation {
    checkActor(actor);
    checkNumber(into, 'into');
    if (!Array.isArray(duplicatesInput) || duplicatesInput.length === 0)
      invalid('merge needs the candidate numbers of the duplicates');
    const list: unknown[] = duplicatesInput;
    for (const n of list) checkNumber(n, 'each duplicate');
    // Each one was checked above.
    const duplicates = list as number[];
    return mutate(
      (state) => {
        const r = liveRound(state, { statuses: ['reviewing', 'verifying'] });
        const inRound = (n: number): Finding | undefined =>
          candidatesIn(state, r).find((f) => f.candidate === n);
        // A duplicateOf key names a finding the review holds.
        const candidateOfId = (id: string): number =>
          (state.findings.find((f) => f.id === id) as Finding).candidate;
        const primary = inRound(into);
        const problems: Reason[] = [];
        const unknown = (n: number): Reason =>
          reason(
            'unknown-candidate',
            `candidate ${n} is not part of round ${r.round}; candidates: ${listOf(candidatesIn(state, r).map((f) => f.candidate))}`,
            { candidate: n }
          );
        if (!primary) problems.push(unknown(into));
        else if (primary.duplicateOf)
          problems.push(
            reason(
              'duplicate',
              `candidate ${into} is itself a duplicate of candidate ${candidateOfId(primary.duplicateOf)}`,
              { candidate: into }
            )
          );
        for (const n of duplicates) {
          const f = inRound(n);
          if (!f) problems.push(unknown(n));
          else if (n === into)
            problems.push(
              reason('self-merge', `candidate ${n} cannot be merged into itself`, { candidate: n })
            );
          else if (Object.keys(f.decisions).length > 0)
            problems.push(
              reason(
                'has-decisions',
                `candidate ${n} already has decisions; merge duplicates before verifying`,
                { candidate: n }
              )
            );
        }
        if (problems.length > 0) refuse('the merge was not recorded', problems);
        // With no problems, the primary and every duplicate are in the round.
        const target = primary as Finding;
        const todo = duplicates
          .map((n) => inRound(n) as Finding)
          .filter((f) => f.duplicateOf !== target.id)
          .map((f) => f.id);
        return todo.length > 0
          ? [
              {
                type: 'finding.merged',
                actor,
                data: { round: r.round, into: target.id, ids: [...new Set(todo)] },
              },
            ]
          : [];
      },
      { opId }
    );
  }

  /**
   * Write the round's report, raising an escalation for each disputed finding.
   * @param input The caller.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function report({ actor, opId }: Caller): Mutation {
    checkActor(actor);
    return mutate(
      (state) => {
        const r = liveRound(state, { statuses: ['verifying'] });
        const p = reportPlan(state, r);
        if (p.missing.length > 0) refuse('the report is not ready', p.missing);
        const escalated = p.escalate.map((x) => x.finding);
        // Reported and disputed findings get their numbers now, so the person
        // settling a dispute and the report name findings the same way.
        const numbers = numberReport(state, [...p.reported, ...escalated]);
        // Every escalated finding was numbered above.
        const numberOf = (id: string): number =>
          (numbers.find((x) => x.finding === id) as { n: number }).n;
        let n = state.escalations.length;
        const open = new Set(
          state.escalations.filter((x) => x.round === r.round && x.finding).map((x) => x.finding)
        );
        // An escalation for each new dispute, then the report.
        const events = p.escalate
          .filter((x) => !open.has(x.finding))
          .map((x): ReviewEventInput => {
            // The plan escalates findings the review holds.
            const f = state.findings.find((y) => y.id === x.finding) as Finding;
            const message = `verifiers disagree on finding ${numberOf(x.finding)}, ${f.title} (${x.verdicts}); a person decides whether it is real`;
            return {
              type: 'escalation.raised',
              actor: 'agent:harness',
              data: { id: `E${++n}`, round: r.round, code: x.code, message, finding: x.finding },
            };
          });
        const gaps = Object.entries(r.gaps).map(([slot, g]) => ({
          slot,
          reason: g.reason,
          acceptedBy: g.actor,
        }));
        events.push({
          type: 'review.reported',
          actor,
          data: {
            round: r.round,
            report: {
              reported: p.reported,
              dropped: p.dropped,
              escalated,
              numbers,
              coverage: { complete: gaps.length === 0, gaps },
            },
          },
        });
        return events;
      },
      { opId }
    );
  }

  /**
   * A person approves or rejects an escalation.
   * @param input The escalation, approve or reject, and why.
   * @param input.id The escalation, such as E1.
   * @param input.decision approve or reject.
   * @param input.reason Why.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function resolveEscalation({
    id,
    decision,
    reason: why,
    actor,
    opId,
  }: ResolveEscalationInput): Mutation {
    checkActor(actor, { human: true });
    if (!isOneOf(['approve', 'reject'] as const, decision))
      invalid(`decision must be approve or reject, got ${JSON.stringify(decision)}`);
    if (typeof why !== 'string' || !why.trim()) invalid('resolving an escalation needs a reason');
    return mutate(
      (state) => {
        const x = state.escalations.find((y) => y.id === id);
        if (!x)
          refuse(`no escalation ${JSON.stringify(id)}`, [
            reason(
              'unknown-escalation',
              `open escalations: ${
                state.escalations
                  .filter((y) => y.status === 'open')
                  .map((y) => y.id)
                  .join(', ') || 'none'
              }`
            ),
          ]);
        if (x.status !== 'open') {
          // A settled escalation has its resolution.
          const resolution = x.resolution as Resolution;
          if (resolution.decision === decision && resolution.reason === why) return [];
          refuse(`escalation ${id} is already ${x.status}`, [
            reason('resolved', `${id} was ${x.status} by ${resolution.actor}`),
          ]);
        }
        if (x.round !== state.round || (state.rounds[x.round] as Round).status === 'invalidated') {
          refuse(`escalation ${id} belongs to an invalidated round`, [
            reason(
              'invalidated',
              'start the review again; the new round raises its own escalations'
            ),
          ]);
        }
        return [{ type: 'escalation.resolved', actor, data: { id: x.id, decision, reason: why } }];
      },
      { opId }
    );
  }

  /**
   * Record what became of a reported finding, from this round or an earlier
   * one: a follow-up round is often where an older finding turns out fixed.
   * A finding triaged needs-judgment is a person's call, so only a person can
   * dispose of it.
   * @param input The finding number, its disposition, and a note.
   * @param input.finding The finding number.
   * @param input.as What became of it.
   * @param input.note A note.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function dispose({ finding: number, as, note = null, actor, opId }: DisposeInput): Mutation {
    checkActor(actor);
    checkNumber(number, 'finding');
    if (!isOneOf(DISPOSITIONS, as))
      invalid(`disposition must be one of ${DISPOSITIONS.join(', ')}, got ${JSON.stringify(as)}`);
    return mutate(
      (state) => {
        if (!activeRound(state))
          refuse('no review has started', [reason('not-started', 'start a review first')]);
        const f = findingOf(state, number);
        const finding = f.id;
        // A numbered finding belongs to a round that has reported.
        const r = state.rounds[f.round] as Round & { report: Report };
        // Reported findings, and disputed findings a person said are real. A
        // numbered finding that is neither is a dispute still open, or one a
        // person rejected.
        const dispute = state.escalations.find((x) => x.round === f.round && x.finding === finding);
        if (!r.report.reported.includes(finding) && dispute?.status !== 'approved') {
          const why =
            dispute?.status === 'rejected'
              ? `a person settled finding ${number} as not a problem`
              : `verifiers disagree on finding ${number}; a person settles that first${dispute ? ` (review resolve --escalation ${dispute.id})` : ''}`;
          refuse(`finding ${number} is not open`, [
            reason(dispute?.status === 'rejected' ? 'dispute-rejected' : 'disputed', why, {
              finding: number,
            }),
          ]);
        }
        if (f.decisions['finding-triage']?.at(-1)?.label === 'needs-judgment')
          checkActor(actor, { human: true });
        // Clearing a finding that would block a merge overrides an
        // independent verification, so only a person can do it.
        const disqualifying: readonly string[] = r.policy.resolved.actions?.merge
          ?.disqualifying ?? ['blocker', 'should-fix'];
        const sev = f.decisions['finding-severity']?.at(-1)?.label ?? null;
        if (CLEARING.has(as) && (sev === null || disqualifying.includes(sev)))
          checkActor(actor, { human: true });
        if (f.disposition?.as === as && f.disposition?.note === note) return [];
        return [{ type: 'finding.disposed', actor, data: { round: f.round, finding, as, note } }];
      },
      { opId }
    );
  }

  /**
   * Classify the change as a whole, such as deps-patch or feature. A
   * classification is evidence for the merge policy, never permission.
   * @param input The category, the classifier's confidence and rationale, the classifier, and the head.
   * @param input.category The category, such as deps-patch.
   * @param input.probability The classifier's confidence, from 0 to 1.
   * @param input.rationale Why.
   * @param input.classifier The model that classified, and its family.
   * @param input.head The head the caller worked on.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function classify({
    category,
    probability,
    rationale = null,
    classifier: classifierInput,
    head,
    actor,
    opId,
  }: ClassifyInput): Mutation {
    checkActor(actor);
    if (!isOneOf(CATEGORIES, category))
      invalid(`category must be one of ${CATEGORIES.join(', ')}, got ${JSON.stringify(category)}`);
    if (typeof probability !== 'number' || !(probability >= 0 && probability <= 1))
      invalid(`probability must be from 0 to 1, got ${JSON.stringify(probability)}`);
    checkModel(classifierInput?.model, 'classifier.model');
    // checkModel has found a model in it, so the classifier is an object.
    const classifier = classifierInput as ModelInput & { model: string };
    return mutate(
      (state) => {
        const r = liveRound(state, { statuses: ['reviewing', 'verifying', 'reported'] });
        checkHead(r, head);
        if (
          r.policy.resolved.evidence.decision.includes('rationale') &&
          !(typeof rationale === 'string' && rationale.trim())
        ) {
          refuse('the classification was not recorded', [
            reason('decision-field', 'rationale is required by policy evidence.decision'),
          ]);
        }
        const c = r.classification;
        // A different category can lift an escalation, such as
        // security-sensitive to deps-patch, so only a person can change it.
        if (c && c.category !== category) checkActor(actor, { human: true });
        if (
          c &&
          c.category === category &&
          c.probability === probability &&
          c.rationale === rationale &&
          c.classifier.model === classifier.model
        )
          return [];
        const fam = classifier.family ?? familyOf(classifier.model);
        return [
          {
            type: 'change.classified',
            actor,
            data: {
              round: r.round,
              category,
              probability,
              rationale,
              classifier: { model: classifier.model, family: fam },
            },
          },
        ];
      },
      { opId }
    );
  }

  /**
   * Record the host's review thread that carries a finding, such as a GitHub
   * pull request comment, so replies in that thread can be traced back to it.
   * @param input The finding number, the thread's ID, and its URL.
   * @param input.finding The finding number.
   * @param input.thread The thread's ID.
   * @param input.url The thread's https URL.
   * @param input.actor Who calls: human:<name> or agent:<runtime>.
   * @param input.opId The operation's ID, which makes a retry safe.
   * @returns The result.
   */
  function link({
    finding: number,
    thread,
    url: urlInput = null,
    actor,
    opId,
  }: LinkInput): Mutation {
    checkActor(actor);
    checkNumber(number, 'finding');
    if (typeof thread !== 'string' || !thread.trim()) invalid('link needs a thread ID');
    if (urlInput != null && !isHttpsUrl(urlInput))
      invalid(`url must be an https URL, got ${JSON.stringify(urlInput)}`);
    // Left out, the url is null; given, it is an https URL.
    const url = urlInput as string | null;
    return mutate(
      (state) => {
        const f = findingOf(state, number);
        if (f.thread?.id === thread && f.thread.url === url) return [];
        return [{ type: 'finding.linked', actor, data: { finding: f.id, thread, url } }];
      },
      { opId }
    );
  }

  return {
    log,
    read,
    start,
    recordRun,
    acceptGap,
    advance,
    decide,
    merge,
    report,
    resolveEscalation,
    dispose,
    classify,
    link,
    coverageReasons,
    reportPlan,
  };
}
