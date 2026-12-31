// What the review needs next, and who it is waiting on. Agents loop on
// next(); a person can use it the same way. inbox() lists only what is
// waiting on a person, with one short ask each, so nobody wades through
// every finding.
import { CATEGORIES, type Category, type Depth } from '../policy/defaults.ts';
import type { ReviewId } from '../store/paths.ts';
import type { DecisionKind } from './kinds.ts';
import { publicReport, type PublicReport } from './numbers.ts';
import type {
  DecisionRecord,
  Finding,
  FindingAuthor,
  Invalidation,
  PanelRequirements,
  Report,
  ReviewState,
  Round,
  RunRecord,
} from './reducer.ts';
import { activeRound, legacyRounds } from './review.ts';

/**
 * Where a review is, as next reports it.
 */
export type NextStatus =
  'not-started' | 'invalidated' | 'reviewing' | 'verifying' | 'reported' | 'complete';

/**
 * Who the review waits on: an agent, a person, or nobody when it is done.
 */
export type WaitingOn = 'agent' | 'human' | null;

/**
 * One thing waiting on a person, with a short ask.
 */
export interface HumanAsk {
  code: string;
  ask: string;
  escalation?: string;
  slot?: string;
  finding?: number | null;
}

/**
 * A candidate as a verifier needs it: its number, what it claims and where.
 */
export interface CandidateSummary {
  candidate: number;
  title: string;
  file: string | null;
  line: number | null;
}

/**
 * Which models may judge a finding: not its author's model or family.
 */
export interface VerifierConstraint {
  notFamily?: string;
  notModel?: string;
  notModels?: string[];
}

/**
 * A finding to verify, or to verify again.
 */
export interface VerifyTask extends CandidateSummary {
  author: FindingAuthor;
  verifierMust: VerifierConstraint;
}

/**
 * A finding that needs decisions of these kinds.
 */
export interface DecideTask extends VerifyTask {
  kinds: DecisionKind[];
}

/**
 * A slot to run, or run again.
 */
export interface RunTask {
  slot: string;
  lens: string;
  retry: boolean;
  lastError: string | null;
}

/**
 * The next action, by what to do.
 */
export type NextAction =
  | { do: 'start'; why?: string }
  | {
      do: 'run';
      slots: RunTask[];
      requirements: PanelRequirements;
      familiesSoFar: (string | null)[];
    }
  | { do: 'advance' }
  | { do: 'verify'; findings: VerifyTask[] }
  | { do: 'decide'; findings: DecideTask[] }
  | { do: 'verify-again'; findings: VerifyTask[] }
  | { do: 'classify'; categories: readonly Category[] }
  | { do: 'report' }
  | { do: 'resolve'; escalations: string[] }
  | { do: 'dispose'; findings: (number | null)[] };

/**
 * What the review needs next, and who it is waiting on. Which fields are
 * present depends on the status: round, head and depth once a round is
 * active, roundsSoFar before one is or when it is invalidated, report once
 * it has reported, and note before the first round.
 */
export interface Next {
  status: NextStatus;
  round?: number;
  head?: string;
  depth?: Depth;
  roundsSoFar?: number;
  waitingOn: WaitingOn;
  action: NextAction | null;
  human: HumanAsk[];
  note?: string | null;
  report?: PublicReport | null;
}

/**
 * One ask in the inbox, with the review it belongs to.
 */
export interface InboxItem extends HumanAsk {
  repo: string;
  key: string;
  round: number | null;
}

// A candidate as a verifier needs it: its number, what it claims and where.
const candidate = (f: Finding): CandidateSummary => ({
  candidate: f.candidate,
  title: f.title,
  file: f.file,
  line: f.line,
});
const where = (f: Finding): string => `${f.file ?? 'no file'}${f.line ? `:${f.line}` : ''}`;

// Merge eligibility needs the change classified; ask for it only then.
const requiresClassification = (r: Round): boolean =>
  r.policy.resolved.actions?.merge?.enabled === true && !r.classification;

const pendingSlots = (r: Round) =>
  r.plan.slots.filter((s) => r.runs[s.id]?.status !== 'ok' && !Object.hasOwn(r.gaps, s.id));

// The shape of the answer depends on its status. Next is one type with the
// fields that depend on the status optional, so callers can read report or
// action.categories without first telling the statuses apart.
/**
 * What the review needs next, and who it is waiting on.
 * @param state The review state.
 * @returns The status, the next action, and what waits on a person.
 */
export function next(state: ReviewState): Next {
  const r = activeRound(state);
  const open = state.escalations.filter((x) => x.status === 'open' && x.round === state.round);
  const numberOf = (id: string): number | null =>
    state.findings.find((f) => f.id === id)?.number ?? null;
  const human: HumanAsk[] = open.map((x) => ({
    escalation: x.id,
    code: x.code,
    ask: x.message,
    ...(x.finding && { finding: numberOf(x.finding) }),
  }));

  // Rounds so far, with imported v1 rounds, so a caller can see the round
  // cap coming. The cap itself comes from the trusted policy at start.
  const roundsSoFar = state.round + legacyRounds(state);
  if (!r) {
    return {
      status: 'not-started',
      waitingOn: 'agent',
      action: { do: 'start' },
      roundsSoFar,
      human,
      note:
        state.legacy.length > 0
          ? 'this review has v1 history only; it has not been reviewed under a version 1 policy'
          : null,
    };
  }
  if (r.status === 'invalidated') {
    return {
      status: 'invalidated',
      round: r.round,
      roundsSoFar,
      waitingOn: 'agent',
      // An invalidated round records why.
      action: { do: 'start', why: (r.invalidated as Invalidation).reason },
      human: [],
    };
  }
  const base = { round: r.round, head: r.binding.head, depth: r.depth.depth };

  if (r.status === 'reviewing') {
    const pending = pendingSlots(r);
    if (pending.length > 0) {
      const failed = pending.filter((s) => r.runs[s.id]);
      return {
        status: 'reviewing',
        ...base,
        waitingOn: 'agent',
        action: {
          do: 'run',
          slots: pending.map((s) => ({
            slot: s.id,
            lens: s.lens,
            retry: Object.hasOwn(r.runs, s.id),
            lastError: r.runs[s.id]?.reason ?? null,
          })),
          requirements: r.plan.requirements,
          familiesSoFar: [
            ...new Set(
              Object.values(r.runs)
                .filter((x) => x.status === 'ok')
                .map((x) => x.family)
            ),
          ],
        },
        human: [
          ...human,
          ...failed.map((s) => ({
            slot: s.id,
            code: 'run-failed',
            // A failed slot has a run.
            ask: `slot ${s.id} failed (${(r.runs[s.id] as RunRecord).reason}); retry it, or accept the gap`,
          })),
        ],
      };
    }
    return { status: 'reviewing', ...base, waitingOn: 'agent', action: { do: 'advance' }, human };
  }

  if (r.status === 'verifying') {
    const findings = state.findings.filter((f) => f.round === r.round && !f.duplicateOf);
    const policy = r.policy.resolved;
    const verify = findings
      .filter((f) => (f.decisions['finding-verification'] ?? []).length === 0)
      .map((f): VerifyTask => ({
        ...candidate(f),
        author: f.author,
        verifierMust:
          policy.independence.verifier === 'family'
            ? { notFamily: f.author.family }
            : { notModel: f.author.model },
      }));
    if (verify.length > 0)
      return {
        status: 'verifying',
        ...base,
        waitingOn: 'agent',
        action: { do: 'verify', findings: verify },
        human,
      };
    const decide: DecideTask[] = [];
    const again: VerifyTask[] = [];
    for (const f of findings) {
      // Every finding here has been verified: verify is empty.
      const v = f.decisions['finding-verification'] as DecisionRecord[];
      const isConfirmed =
        v.every((x) => x.label === 'confirmed') &&
        Math.min(...v.map((x) => x.probability)) >= policy.thresholds.report;
      // A disputed finding goes to a person, who needs its severity and
      // origin to see what it would block. It is triaged too, in case the
      // person says it is real.
      const isDisputed = new Set(v.map((x) => x.label)).size > 1;
      if (!isConfirmed && !isDisputed) continue;
      const kinds = (['finding-severity', 'finding-origin', 'finding-triage'] as const).filter(
        (k) => !f.decisions[k]?.length
      );
      if (kinds.length > 0)
        decide.push({
          ...candidate(f),
          kinds,
          author: f.author,
          verifierMust:
            policy.independence.verifier === 'family'
              ? { notFamily: f.author.family }
              : { notModel: f.author.model },
        });
      if (isDisputed) continue;
      if (
        f.decisions['finding-severity']?.at(-1)?.label === 'blocker' &&
        policy.independence.secondVerifierForBlockers &&
        new Set(v.map((x) => x.verifier.model)).size < 2
      ) {
        again.push({
          ...candidate(f),
          author: f.author,
          verifierMust: {
            notModels: [f.author.model, ...v.map((x) => x.verifier.model)],
            ...(policy.independence.verifier === 'family' && { notFamily: f.author.family }),
          },
        });
      }
    }
    if (decide.length > 0)
      return {
        status: 'verifying',
        ...base,
        waitingOn: 'agent',
        action: { do: 'decide', findings: decide },
        human,
      };
    if (again.length > 0)
      return {
        status: 'verifying',
        ...base,
        waitingOn: 'agent',
        action: { do: 'verify-again', findings: again },
        human,
      };
    if (requiresClassification(r))
      return {
        status: 'verifying',
        ...base,
        waitingOn: 'agent',
        action: { do: 'classify', categories: CATEGORIES },
        human,
      };
    return { status: 'verifying', ...base, waitingOn: 'agent', action: { do: 'report' }, human };
  }

  // reported: the review is done once no escalation is open. Judgment calls
  // on reported findings still wait on a person, and are listed for them.
  // A reported round has its report.
  const roundReport = r.report as Report;
  const calls = state.findings
    .filter(
      (f) =>
        f.round === r.round &&
        roundReport.reported.includes(f.id) &&
        !f.disposition &&
        f.decisions['finding-triage']?.at(-1)?.label === 'needs-judgment'
    )
    .map((f): HumanAsk & { finding: number | null } => ({
      finding: f.number,
      code: 'needs-judgment',
      ask: `finding ${f.number}, ${f.title} (${where(f)}), needs your call`,
    }));
  const report = publicReport(state, r.report);
  if (open.length > 0)
    return {
      status: 'reported',
      ...base,
      waitingOn: 'human',
      action: { do: 'resolve', escalations: open.map((x) => x.id) },
      human: [...human, ...calls],
      report,
    };
  if (requiresClassification(r))
    return {
      status: 'complete',
      ...base,
      waitingOn: 'agent',
      action: { do: 'classify', categories: CATEGORIES },
      human: calls,
      report,
    };
  return {
    status: 'complete',
    ...base,
    waitingOn: calls.length > 0 ? 'human' : null,
    action: calls.length > 0 ? { do: 'dispose', findings: calls.map((c) => c.finding) } : null,
    human: calls,
    report,
  };
}

/**
 * Everything waiting on a person, across reviews.
 * @param reviews Each review's reference and state.
 * @returns One item per ask, with the review it belongs to.
 */
export function inbox(reviews: Iterable<{ ref: ReviewId; state: ReviewState }>): InboxItem[] {
  const items: InboxItem[] = [];
  for (const { ref, state } of reviews) {
    const n = next(state);
    for (const h of n.human)
      items.push({ repo: ref.repo, key: ref.key, round: n.round ?? null, ...h });
  }
  return items;
}
