// Review state, rebuilt from the event log. Every event is applied the same
// way whether a person or an agent wrote it.
import type { Category, Policy } from '../policy/defaults.ts';
import type { DepthChoice } from '../policy/depth.ts';
import type { PolicySource, PolicyWarning } from '../policy/load.ts';
import type { AppliedOverride } from '../policy/overrides.ts';
import type { BranchTip } from '../policy/trust.ts';
import type { LoggedEvent } from '../store/event-log.ts';
import { LEGACY_IMPORTED, type LegacyImportedData, type LegacyLedger } from '../store/legacy-v1.ts';
import { WorkflowError, UNKNOWN_EVENT } from './errors.ts';
import type { DecisionKind, Disposition, RunStatus, RunnerKind } from './kinds.ts';
import { numberReport, type ReportNumber } from './numbers.ts';

// Bump when the state shape changes, so cached snapshots are rebuilt.
export const REDUCER_VERSION = 'review/6';

// ---------------------------------------------------------------------------
// State

/**
 * A v1 ledger imported into the review, as history.
 */
export interface LegacyEntry {
  path: string;
  digest: string;
  rounds: number;
  /**
   * How many v1 rounds count toward the round cap. Internal; status leaves it out.
   */
  reviews?: number;
  findings: number;
  seq: number;
}

/**
 * One reviewer slot in a round's panel.
 */
export interface Slot {
  id: string;
  lens: string;
}

/**
 * What the panel needs before it can move on to verifying.
 */
export interface PanelRequirements {
  minReviewers: number;
  minFamilies: number;
  requiredLenses: string[];
}

/**
 * The panel a round plans to run.
 */
export interface ReviewPlan {
  slots: Slot[];
  requirements: PanelRequirements;
}

/**
 * The exact revisions and policy a round reviews.
 */
export interface Binding {
  target: BranchTip;
  head: string;
  mergeBase: string;
  policyDigest: string;
  policySourceDigest: string | null;
}

/**
 * The policy a round started with: where it came from, its digest, the
 * overrides applied, its warnings, and every setting as resolved. A round
 * from an older build may lack newer settings, such as actions.merge.
 */
export interface RoundPolicy {
  source: PolicySource;
  effectiveDigest: string;
  overrides?: AppliedOverride[];
  warnings: PolicyWarning[];
  resolved: Policy;
}

/**
 * A model and the family it belongs to.
 */
export interface ModelIdentity {
  model: string;
  family: string;
}

/**
 * What ran a reviewer: the harness itself, or a caller who says it did.
 */
export interface Runner {
  kind: RunnerKind;
  name?: string;
  [detail: string]: unknown;
}

/**
 * A reviewer slot's run, as the run.recorded event holds it.
 */
export interface RunData {
  round: number;
  slot: string;
  lens: string;
  status: RunStatus;
  model: string | null;
  family: string | null;
  runner: Runner;
  inputsDigest: string | null;
  reason: string | null;
  /**
   * How many findings the run made.
   */
  findings: number;
  findingsDigest: string;
}

/**
 * A reviewer slot's run, with who recorded it and when.
 */
export interface RunRecord extends RunData {
  at: string;
  actor: string;
}

/**
 * A slot a person let the panel go ahead without.
 */
export interface Gap {
  reason: string;
  actor: string;
  at: string;
}

/**
 * Why a round no longer counts.
 */
export interface Invalidation {
  reason: string;
  changed: string[];
  at: string;
}

/**
 * What kind of change the round's change is, and who said so.
 */
export interface Classification {
  category: Category;
  probability: number;
  rationale: string | null;
  classifier: ModelIdentity;
  actor: string;
  at: string;
}

/**
 * A slot the report ran without, and who accepted the gap.
 */
export interface CoverageGap {
  slot: string;
  reason: string;
  acceptedBy: string;
}

/**
 * Whether the panel ran every slot.
 */
export interface Coverage {
  complete: boolean;
  gaps: CoverageGap[];
}

/**
 * A round's report as the review.reported event holds it: findings by
 * internal key. Reports from before 0.3 have no numbers.
 */
export interface StoredReport {
  reported: string[];
  dropped: string[];
  escalated: string[];
  numbers?: ReportNumber[];
  coverage: Coverage;
}

/**
 * A round's report in the state, with numbers and when it was made.
 */
export interface Report extends StoredReport {
  numbers: ReportNumber[];
  at: string;
}

/**
 * Where a round is.
 */
export type RoundStatus = 'reviewing' | 'verifying' | 'reported' | 'invalidated';

/**
 * One review round.
 */
export interface Round {
  round: number;
  status: RoundStatus;
  startedAt: string;
  startedBy: string;
  binding: Binding;
  policy: RoundPolicy;
  depth: DepthChoice;
  /**
   * Started past the policy's round cap, by a person.
   */
  pastCap: boolean;
  plan: ReviewPlan;
  runs: Record<string, RunRecord>;
  gaps: Record<string, Gap>;
  report: Report | null;
  invalidated: Invalidation | null;
  classification: Classification | null;
}

/**
 * A place a finding applies: a file, and optionally a line in it.
 */
export interface Place {
  file: string;
  line: number | null;
}

/**
 * What a finding claims, as a reviewer reported it.
 */
export interface FindingDetails {
  title: string;
  file: string | null;
  line: number | null;
  precondition: string | null;
  scenario: string | null;
  evidence: string | null;
  class: string | null;
  instances: Place[];
  axiom: string | null;
  lens: string;
}

/**
 * The slot and model that made a finding.
 */
export interface FindingAuthor {
  slot: string;
  model: string;
  family: string;
}

/**
 * One decision about a finding.
 */
export interface DecisionRecord {
  label: string;
  probability: number;
  rationale: string | null;
  verifier: ModelIdentity;
  actor: string;
  at: string;
  seq: number;
}

/**
 * What became of a finding, and who said so.
 */
export interface DispositionRecord {
  as: Disposition;
  note: string | null;
  actor: string;
  at: string;
}

/**
 * The host's review thread that carries a finding.
 */
export interface Thread {
  id: string;
  url: string | null;
  actor: string;
  at: string;
}

/**
 * A finding. id is the internal key (F1, F2) that only ties events
 * together; candidate and number are what people and agents use.
 */
export interface Finding extends FindingDetails {
  id: string;
  round: number;
  candidate: number;
  number: number | null;
  author: FindingAuthor;
  duplicateOf: string | null;
  decisions: Partial<Record<DecisionKind, DecisionRecord[]>>;
  disposition: DispositionRecord | null;
  thread: Thread | null;
}

/**
 * A person's answer to an escalation.
 */
export interface Resolution {
  decision: 'approve' | 'reject';
  reason: string;
  actor: string;
  at: string;
}

/**
 * Something waiting on a person. finding is an internal key.
 */
export interface Escalation {
  id: string;
  round: number;
  code: string;
  message: string;
  path: string | null;
  finding: string | null;
  status: 'open' | 'approved' | 'rejected';
  raisedAt: string;
  resolution: Resolution | null;
}

/**
 * A review's state, rebuilt from its event log.
 */
export interface ReviewState {
  legacy: LegacyEntry[];
  /**
   * The active round's number; 0 before the first.
   */
  round: number;
  rounds: Record<number, Round>;
  findings: Finding[];
  escalations: Escalation[];
}

// ---------------------------------------------------------------------------
// Events

/**
 * The data of a review.started event.
 */
export interface ReviewStartedData {
  round: number;
  binding: Binding;
  policy: RoundPolicy;
  depth: DepthChoice;
  pastCap?: boolean;
  plan: ReviewPlan;
  changedPaths?: number;
}

/**
 * The data of a change.classified event.
 */
export interface ChangeClassifiedData {
  round: number;
  category: Category;
  probability: number;
  rationale: string | null;
  classifier: ModelIdentity;
}

/**
 * The data of a review.invalidated event.
 */
export interface ReviewInvalidatedData {
  round: number;
  reason: string;
  changed: string[];
}

/**
 * The data of a gap.accepted event.
 */
export interface GapAcceptedData {
  round: number;
  slot: string;
  reason: string;
}

/**
 * The data of a finding.added event. Findings recorded by 0.1 have no class,
 * instances or axiom; before 0.3 there is no candidate number.
 */
export interface FindingAddedData {
  round: number;
  id: string;
  candidate?: number;
  author: FindingAuthor;
  finding: Omit<FindingDetails, 'class' | 'instances' | 'axiom'> &
    Partial<Pick<FindingDetails, 'class' | 'instances' | 'axiom'>>;
}

/**
 * The data of a finding.linked event. finding is an internal key.
 */
export interface FindingLinkedData {
  finding: string;
  thread: string;
  url: string | null;
}

/**
 * The data of a finding.merged event: internal keys.
 */
export interface FindingMergedData {
  round: number;
  into: string;
  ids: string[];
}

/**
 * The data of a decision.recorded event. finding is an internal key.
 */
export interface DecisionRecordedData {
  round: number;
  finding: string;
  kind: DecisionKind;
  label: string;
  probability: number;
  rationale: string | null;
  verifier: ModelIdentity;
}

/**
 * The data of a finding.disposed event. finding is an internal key.
 */
export interface FindingDisposedData {
  round: number;
  finding: string;
  as: Disposition;
  note: string | null;
}

/**
 * The data of a review.advanced event.
 */
export interface ReviewAdvancedData {
  round: number;
  to: RoundStatus;
}

/**
 * The data of a review.reported event.
 */
export interface ReviewReportedData {
  round: number;
  report: StoredReport;
}

/**
 * The data of an escalation.raised event. finding is an internal key.
 */
export interface EscalationRaisedData {
  id: string;
  round: number;
  code: string;
  message: string;
  path?: string | null;
  finding?: string | null;
}

/**
 * The data of an escalation.resolved event.
 */
export interface EscalationResolvedData {
  id: string;
  decision: 'approve' | 'reject';
  reason: string;
}

/**
 * Every event a review's log holds, as stored.
 */
export type ReviewEvent =
  | LoggedEvent<typeof LEGACY_IMPORTED, LegacyImportedData>
  | LoggedEvent<'review.started', ReviewStartedData>
  | LoggedEvent<'change.classified', ChangeClassifiedData>
  | LoggedEvent<'review.invalidated', ReviewInvalidatedData>
  | LoggedEvent<'run.recorded', RunData>
  | LoggedEvent<'gap.accepted', GapAcceptedData>
  | LoggedEvent<'finding.added', FindingAddedData>
  | LoggedEvent<'finding.linked', FindingLinkedData>
  | LoggedEvent<'finding.merged', FindingMergedData>
  | LoggedEvent<'decision.recorded', DecisionRecordedData>
  | LoggedEvent<'finding.disposed', FindingDisposedData>
  | LoggedEvent<'review.advanced', ReviewAdvancedData>
  | LoggedEvent<'review.reported', ReviewReportedData>
  | LoggedEvent<'escalation.raised', EscalationRaisedData>
  | LoggedEvent<'escalation.resolved', EscalationResolvedData>;

/**
 * An event as a caller appends it: the stored event without the log's own fields.
 */
export type ReviewEventInput = ReviewEvent extends infer E
  ? E extends LoggedEvent<infer Type, infer Data>
    ? { type: Type; actor: string; data: Data }
    : never
  : never;

// ---------------------------------------------------------------------------
// Reducer

/**
 * The state of a review with no events.
 * @returns A new, empty state.
 */
export const initialState = (): ReviewState => ({
  legacy: [],
  round: 0,
  rounds: {},
  findings: [],
  escalations: [],
});

// A logged event names a round its log started.
const current = (s: ReviewState, round: number): Round => s.rounds[round] as Round;
// A logged event names a finding its log added.
const findingById = (s: ReviewState, id: string): Finding =>
  s.findings.find((x) => x.id === id) as Finding;

/**
 * How many v1 rounds reviewed new code. The v1 tools started a round on
 * every run, so a retry at the same head added one; the round cap does not
 * count those (see start). A v1 round with no head counts on its own.
 * @param ledger A v1 ledger.
 * @returns The number of v1 rounds that count toward the cap.
 */
export function legacyReviews(ledger: Partial<LegacyLedger> | null | undefined): number {
  const rounds: unknown[] = Array.isArray(ledger?.rounds) ? ledger.rounds : [];
  const heads = new Set<string>();
  let headless = 0;
  for (const r of rounds) {
    const head = (r as { head?: unknown } | null | undefined)?.head;
    if (typeof head === 'string' && head) heads.add(head);
    else headless++;
  }
  return heads.size + headless;
}

/**
 * Applies one event to the review state.
 * @param state The state so far, which this changes.
 * @param event The event to apply.
 * @returns The same state, with the event applied.
 */
export function reduce(state: ReviewState, event: ReviewEvent): ReviewState {
  const s = state;
  switch (event.type) {
    case LEGACY_IMPORTED: {
      const d = event.data;
      s.legacy = s.legacy.filter((l) => l.path !== d.source.path);
      s.legacy.push({
        path: d.source.path,
        digest: d.source.digest,
        rounds: d.rounds,
        reviews: legacyReviews(d.ledger),
        findings: d.findings,
        seq: event.seq,
      });
      break;
    }
    case 'review.started': {
      const d = event.data;
      s.round = d.round;
      s.rounds[d.round] = {
        round: d.round,
        status: 'reviewing',
        startedAt: event.at,
        startedBy: event.actor,
        binding: d.binding,
        policy: d.policy,
        depth: d.depth,
        // Started past the policy's round cap, by a person.
        pastCap: d.pastCap ?? false,
        plan: d.plan,
        runs: {},
        gaps: {},
        report: null,
        invalidated: null,
        classification: null,
      };
      break;
    }
    case 'change.classified': {
      const d = event.data;
      current(s, d.round).classification = {
        category: d.category,
        probability: d.probability,
        rationale: d.rationale,
        classifier: d.classifier,
        actor: event.actor,
        at: event.at,
      };
      break;
    }
    case 'review.invalidated': {
      const d = event.data;
      current(s, d.round).status = 'invalidated';
      current(s, d.round).invalidated = { reason: d.reason, changed: d.changed, at: event.at };
      break;
    }
    case 'run.recorded': {
      const d = event.data;
      current(s, d.round).runs[d.slot] = { ...d, at: event.at, actor: event.actor };
      break;
    }
    case 'gap.accepted': {
      const d = event.data;
      current(s, d.round).gaps[d.slot] = { reason: d.reason, actor: event.actor, at: event.at };
      break;
    }
    case 'finding.added': {
      const d = event.data;
      // Findings recorded by 0.1 have no class, instances or axiom. Before
      // 0.3 the event has no candidate number: it is the order in the round.
      s.findings.push({
        class: null,
        instances: [],
        axiom: null,
        ...d.finding,
        id: d.id,
        round: d.round,
        candidate: d.candidate ?? s.findings.filter((f) => f.round === d.round).length + 1,
        number: null,
        author: d.author,
        duplicateOf: null,
        decisions: {},
        disposition: null,
        thread: null,
      });
      break;
    }
    case 'finding.linked': {
      const d = event.data;
      findingById(s, d.finding).thread = {
        id: d.thread,
        url: d.url,
        actor: event.actor,
        at: event.at,
      };
      break;
    }
    case 'finding.merged': {
      const d = event.data;
      for (const id of d.ids) findingById(s, id).duplicateOf = d.into;
      break;
    }
    case 'decision.recorded': {
      const d = event.data;
      const f = findingById(s, d.finding);
      (f.decisions[d.kind] ??= []).push({
        label: d.label,
        probability: d.probability,
        rationale: d.rationale,
        verifier: d.verifier,
        actor: event.actor,
        at: event.at,
        seq: event.seq,
      });
      break;
    }
    case 'finding.disposed': {
      const d = event.data;
      const f = findingById(s, d.finding);
      f.disposition = { as: d.as, note: d.note, actor: event.actor, at: event.at };
      break;
    }
    case 'review.advanced': {
      const d = event.data;
      current(s, d.round).status = d.to;
      break;
    }
    case 'review.reported': {
      const d = event.data;
      // Before 0.3 the report has no numbers. They are given here the same
      // way the report gives them now, from the state at the report.
      const numbers =
        d.report.numbers ?? numberReport(s, [...d.report.reported, ...d.report.escalated]);
      for (const x of numbers) findingById(s, x.finding).number = x.n;
      // 0.2 raised its escalations just before this event, with messages
      // that name the finding by its key. Name it by its number instead.
      for (const x of s.escalations) nameByNumber(s, x);
      current(s, d.round).status = 'reported';
      current(s, d.round).report = { ...d.report, numbers, at: event.at };
      break;
    }
    case 'escalation.raised': {
      const d = event.data;
      s.escalations.push({
        id: d.id,
        round: d.round,
        code: d.code,
        message: d.message,
        path: d.path ?? null,
        finding: d.finding ?? null,
        status: 'open',
        raisedAt: event.at,
        resolution: null,
      });
      nameByNumber(s, s.escalations.at(-1) as Escalation);
      break;
    }
    case 'escalation.resolved': {
      const d = event.data;
      const x = s.escalations.find((y) => y.id === d.id) as Escalation;
      x.status = d.decision === 'approve' ? 'approved' : 'rejected';
      x.resolution = { decision: d.decision, reason: d.reason, actor: event.actor, at: event.at };
      break;
    }
    default: {
      // Fail closed: an event this version does not know might be one that
      // matters, such as an invalidation, so the review cannot be read.
      // The type says every event is known; the log may hold one that is not.
      const stray: LoggedEvent = event;
      throw new WorkflowError(
        UNKNOWN_EVENT,
        `event ${stray.seq} has type ${JSON.stringify(stray.type)}, which this version of the harness does not know; upgrade the harness to read this review`
      );
    }
  }
  return s;
}

/**
 * A message 0.2 wrote names its finding by key: "verifiers disagree on F1".
 * Every output passes the message through, so it would show the key. Once
 * the finding has a number, the message names that instead. The log keeps
 * what was written. A message from 0.3 has no key, so this changes nothing.
 * @param s The review state.
 * @param x An escalation, whose message this changes.
 */
function nameByNumber(s: ReviewState, x: Escalation): void {
  if (!x.finding) return;
  const n = s.findings.find((f) => f.id === x.finding)?.number;
  if (n == null) return;
  x.message = x.message.replaceAll(
    new RegExp(String.raw`\b${x.finding}\b`, 'g'),
    () => `finding ${n}`
  );
}
