// Review state, rebuilt from the event log. Every event is applied the same
// way whether a person or an agent wrote it.
import { LEGACY_IMPORTED } from "../store/legacy-v1.ts";
import type { LoggedEvent } from "../store/event-log.ts";
import type { Category, Policy } from "../policy/defaults.ts";
import type { DepthResolution } from "../policy/depth.ts";
import type { AppliedOverride, PolicySource, PolicyWarning } from "../policy/load.ts";
import { WorkflowError, UNKNOWN_EVENT } from "./errors.ts";
import type { Disposition, RunStatus } from "./kinds.ts";
import { numberReport } from "./numbers.ts";
import type { FindingNumber } from "./numbers.ts";

// Bump when the state shape changes, so cached snapshots are rebuilt.
export const REDUCER_VERSION = "review/6";

// The state the reducer builds. Rounds and findings from older versions of
// the harness are filled in with defaults as they are read, so every field
// here is present, if sometimes null.

// An imported v1 ledger.
export interface LegacyEntry {
  path: string;
  digest: string;
  rounds: number;
  // How many v1 rounds count toward the round cap; see legacyReviews.
  reviews: number;
  findings: number;
  seq: number;
}

export interface Binding {
  target: { ref: string; commit: string };
  head: string;
  mergeBase: string;
  policyDigest: string;
  policySourceDigest: string | null;
}

export interface Slot {
  id: string;
  lens: string;
}

export interface Plan {
  slots: Slot[];
  requirements: { minReviewers: number; minFamilies: number; requiredLenses: string[] };
}

export interface RoundPolicy {
  source: PolicySource;
  effectiveDigest: string;
  overrides: AppliedOverride[];
  warnings: PolicyWarning[];
  resolved: Policy;
}

export interface Runner {
  kind: string;
  name?: string;
  [detail: string]: unknown;
}

export interface Run {
  round: number;
  slot: string;
  lens: string;
  status: RunStatus;
  model: string | null;
  family: string | null;
  runner: Runner;
  inputsDigest: string | null;
  reason: string | null;
  findings: number;
  findingsDigest: string;
  at: string;
  actor: string;
}

export interface Gap {
  reason: string;
  actor: string;
  at: string;
}

export interface ReportCoverage {
  complete: boolean;
  gaps: { slot: string; reason: string; acceptedBy: string }[];
}

// A round's report, by internal key.
export interface Report {
  reported: string[];
  dropped: string[];
  escalated: string[];
  numbers: FindingNumber[];
  coverage: ReportCoverage;
  at: string;
}

export interface Model {
  model: string;
  family: string;
}

export interface Classification {
  category: Category;
  probability: number;
  rationale: string | null;
  classifier: Model;
  actor: string;
  at: string;
}

export type RoundStatus = "reviewing" | "verifying" | "reported" | "invalidated";

export interface Round {
  round: number;
  status: RoundStatus;
  startedAt: string;
  startedBy: string;
  binding: Binding;
  policy: RoundPolicy;
  depth: DepthResolution;
  pastCap: boolean;
  plan: Plan;
  runs: Record<string, Run>;
  gaps: Record<string, Gap>;
  report: Report | null;
  invalidated: { reason: string; changed: string[]; at: string } | null;
  classification: Classification | null;
}

export interface Decision {
  label: string;
  probability: number;
  rationale: string | null;
  verifier: Model;
  actor: string;
  at: string;
  seq: number;
}

export interface Place {
  file: string;
  line: number | null;
}

export interface Finding {
  // The internal key, such as F1. No output shows it.
  id: string;
  round: number;
  candidate: number;
  number: number | null;
  author: { slot: string; model: string; family: string };
  duplicateOf: string | null;
  decisions: Partial<Record<string, Decision[]>>;
  disposition: { as: Disposition; note: string | null; actor: string; at: string } | null;
  thread: { id: string; url: string | null; actor: string; at: string } | null;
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

export interface Escalation {
  id: string;
  round: number;
  code: string;
  message: string;
  path: string | null;
  // The internal key of the finding it is about, if any.
  finding: string | null;
  status: "open" | "approved" | "rejected";
  raisedAt: string;
  resolution: { decision: "approve" | "reject"; reason: string; actor: string; at: string } | null;
}

export interface ReviewState {
  legacy: LegacyEntry[];
  round: number;
  rounds: Record<number, Round>;
  findings: Finding[];
  escalations: Escalation[];
}

export const initialState = (): ReviewState => ({
  legacy: [],
  round: 0,
  rounds: {},
  findings: [],
  escalations: [],
});

// Each event names a round, finding or escalation an earlier event created;
// the log's order guarantees it exists.
const current = (s: ReviewState, round: number): Round => s.rounds[round] as Round;
const findingById = (s: ReviewState, id: string): Finding => s.findings.find((f) => f.id === id) as Finding;

// How many v1 rounds reviewed new code. The v1 tools started a round on
// every run, so a retry at the same head added one; the round cap does not
// count those (see start). A v1 round with no head counts on its own.
export function legacyReviews(ledger: { rounds?: unknown } | null | undefined): number {
  const rounds: { head?: unknown }[] = Array.isArray(ledger?.rounds) ? ledger.rounds : [];
  const heads = new Set();
  let headless = 0;
  for (const r of rounds) {
    if (typeof r?.head === "string" && r.head) heads.add(r.head);
    else headless++;
  }
  return heads.size + headless;
}

export function reduce(state: ReviewState, e: LoggedEvent): ReviewState {
  const s = state;
  const d = e.data;
  switch (e.type) {
    case LEGACY_IMPORTED:
      s.legacy = s.legacy.filter((l) => l.path !== d.source.path);
      s.legacy.push({ path: d.source.path, digest: d.source.digest, rounds: d.rounds, reviews: legacyReviews(d.ledger), findings: d.findings, seq: e.seq });
      break;
    case "review.started":
      s.round = d.round;
      s.rounds[d.round] = {
        round: d.round,
        status: "reviewing",
        startedAt: e.at,
        startedBy: e.actor,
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
    case "change.classified":
      current(s, d.round).classification = { category: d.category, probability: d.probability, rationale: d.rationale, classifier: d.classifier, actor: e.actor, at: e.at };
      break;
    case "review.invalidated":
      current(s, d.round).status = "invalidated";
      current(s, d.round).invalidated = { reason: d.reason, changed: d.changed, at: e.at };
      break;
    case "run.recorded":
      current(s, d.round).runs[d.slot] = { ...d, at: e.at, actor: e.actor } as Run;
      break;
    case "gap.accepted":
      current(s, d.round).gaps[d.slot] = { reason: d.reason, actor: e.actor, at: e.at };
      break;
    case "finding.added":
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
    case "finding.linked":
      findingById(s, d.finding).thread = { id: d.thread, url: d.url, actor: e.actor, at: e.at };
      break;
    case "finding.merged":
      for (const id of d.ids) findingById(s, id).duplicateOf = d.into;
      break;
    case "decision.recorded": {
      const f = findingById(s, d.finding);
      (f.decisions[d.kind] ??= []).push({ label: d.label, probability: d.probability, rationale: d.rationale, verifier: d.verifier, actor: e.actor, at: e.at, seq: e.seq });
      break;
    }
    case "finding.disposed": {
      const f = findingById(s, d.finding);
      f.disposition = { as: d.as, note: d.note, actor: e.actor, at: e.at };
      break;
    }
    case "review.advanced":
      current(s, d.round).status = d.to;
      break;
    case "review.reported": {
      // Before 0.3 the report has no numbers. They are given here the same
      // way the report gives them now, from the state at the report.
      const numbers: FindingNumber[] = d.report.numbers ?? numberReport(s, [...d.report.reported, ...d.report.escalated]);
      for (const x of numbers) findingById(s, x.finding).number = x.n;
      // 0.2 raised its escalations just before this event, with messages
      // that name the finding by its key. Name it by its number instead.
      for (const x of s.escalations) nameByNumber(s, x);
      current(s, d.round).status = "reported";
      current(s, d.round).report = { ...d.report, numbers, at: e.at };
      break;
    }
    case "escalation.raised":
      s.escalations.push({ id: d.id, round: d.round, code: d.code, message: d.message, path: d.path ?? null, finding: d.finding ?? null, status: "open", raisedAt: e.at, resolution: null });
      nameByNumber(s, s.escalations.at(-1) as Escalation);
      break;
    case "escalation.resolved": {
      const x = s.escalations.find((y) => y.id === d.id) as Escalation;
      x.status = d.decision === "approve" ? "approved" : "rejected";
      x.resolution = { decision: d.decision, reason: d.reason, actor: e.actor, at: e.at };
      break;
    }
    default:
      // Fail closed: an event this version does not know might be one that
      // matters, such as an invalidation, so the review cannot be read.
      throw new WorkflowError(UNKNOWN_EVENT, `event ${e.seq} has type ${JSON.stringify(e.type)}, which this version of the harness does not know; upgrade the harness to read this review`);
  }
  return s;
}

// A message 0.2 wrote names its finding by key: "verifiers disagree on F1".
// Every output passes the message through, so it would show the key. Once
// the finding has a number, the message names that instead. The log keeps
// what was written. A message from 0.3 has no key, so this changes nothing.
function nameByNumber(s: ReviewState, x: Escalation): void {
  if (!x.finding) return;
  const n = s.findings.find((f) => f.id === x.finding)?.number;
  if (n == null) return;
  x.message = x.message.replace(new RegExp(`\\b${x.finding}\\b`, "g"), `finding ${n}`);
}
