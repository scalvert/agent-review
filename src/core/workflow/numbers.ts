// How findings are named. Each has two numbers that people and agents use,
// and an internal key that neither ever sees.
//
//   candidate  a reviewer's claim in a round: 1, 2, 3 in the order the
//              claims were recorded. Merging and verifying use it, before
//              anything is reported.
//   number     a finding the report shows: 1, 2, 3 in report order. A
//              round's findings are numbered when it reports, after the
//              numbers earlier rounds used, so a number names one finding
//              for the whole review and never changes.
//
// The internal key (F1, F2 in the event log) only ties events together. No
// command takes it and no output shows it.

import type { Finding, Report, ReviewState } from "./reducer.ts";

// Report sections, in report order.
export type Section = "blockers" | "should-fix" | "pre-existing" | "smaller" | "unrated";
export const SECTIONS: readonly Section[] = ["blockers", "should-fix", "pre-existing", "smaller", "unrated"];

// A number the report gave a finding, by its internal key.
export interface FindingNumber {
  n: number;
  finding: string;
  section: Section;
}

export interface Placement {
  severity: string | null;
  origin: string;
  cappedFrom: "blocker" | null;
  section: Section;
}

// Where a finding goes in the report, from its latest severity and origin.
// Only an introduced finding can be a blocker: a missed or pre-existing
// blocker is moved to should-fix.
export function placement(f: Pick<Finding, "decisions">): Placement {
  const severity = f.decisions["finding-severity"]?.at(-1)?.label ?? null;
  const origin = f.decisions["finding-origin"]?.at(-1)?.label ?? "introduced";
  const capped = severity === "blocker" && origin !== "introduced";
  const effective = capped ? "should-fix" : severity;
  let section: Section = "smaller";
  if (effective === "blocker") section = "blockers";
  else if (effective === "should-fix") section = origin === "pre-existing" ? "pre-existing" : "should-fix";
  else if (effective === null) section = "unrated";
  return { severity: effective, origin, cappedFrom: capped ? "blocker" : null, section };
}

// A plain comparison, so the order is the same in every locale.
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// The numbers a round's report gives its findings: in section order, then by
// file, line and candidate, after the highest number already given.
// ids are internal keys, as the report event holds them.
export function numberReport(state: ReviewState, ids: string[]): FindingNumber[] {
  let n = Math.max(0, ...state.findings.map((f) => f.number ?? 0));
  const order = (f: Finding) => SECTIONS.indexOf(placement(f).section);
  return ids
    .map((id) => state.findings.find((f) => f.id === id) as Finding)
    .sort((a, b) => order(a) - order(b) || cmp(String(a.file ?? ""), String(b.file ?? "")) || (a.line ?? 0) - (b.line ?? 0) || a.candidate - b.candidate)
    .map((f) => ({ n: ++n, finding: f.id, section: placement(f).section }));
}

// A round's report as people and agents see it: numbers, never keys.
export interface PublicReport {
  findings: { n: number; section: Section }[];
  disputed: number[];
  // Candidate numbers.
  dropped: number[];
  coverage: Report["coverage"];
  at: string;
}

export function publicReport(state: ReviewState, report: Report | null): PublicReport | null {
  if (!report) return null;
  // Every key in a report names a finding in the same state.
  const by = new Map(state.findings.map((f) => [f.id, f]));
  return {
    findings: report.numbers.filter((x) => report.reported.includes(x.finding)).map((x) => ({ n: x.n, section: x.section })),
    disputed: report.numbers.filter((x) => report.escalated.includes(x.finding)).map((x) => x.n),
    dropped: report.dropped.map((id) => (by.get(id) as Finding).candidate),
    coverage: report.coverage,
    at: report.at,
  };
}

// The state with every finding named by its numbers, never by its key.
export interface PublicState {
  legacy: Omit<ReviewState["legacy"][number], "reviews">[];
  round: number;
  rounds: Record<number, Omit<ReviewState["rounds"][number], "report"> & { report: PublicReport | null }>;
  // duplicateOf is a candidate number.
  findings: (Omit<Finding, "id" | "duplicateOf"> & { duplicateOf: number | null })[];
  // finding is a finding number.
  escalations: (Omit<ReviewState["escalations"][number], "finding"> & { finding: number | null })[];
}

// The full review state, with every finding named by its numbers. This is
// what review status prints.
export function publicState(state: ReviewState): PublicState {
  const by = new Map(state.findings.map((f) => [f.id, f]));
  // Every key in the state names one of its findings.
  const finding = (id: string) => by.get(id) as Finding;
  const s = structuredClone(state);
  return {
    legacy: s.legacy.map(({ reviews: _reviews, ...l }) => l),
    round: s.round,
    rounds: Object.fromEntries(Object.entries(s.rounds).map(([k, r]) => [k, { ...r, report: publicReport(state, r.report) }])),
    findings: s.findings.map(({ id: _id, duplicateOf, ...f }) => ({ ...f, duplicateOf: duplicateOf ? finding(duplicateOf).candidate : null })),
    escalations: s.escalations.map((x) => ({ ...x, finding: x.finding ? finding(x.finding).number : null })),
  };
}
