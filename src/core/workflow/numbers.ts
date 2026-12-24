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
import type {
  Coverage,
  Escalation,
  Finding,
  LegacyEntry,
  Report,
  ReviewState,
  Round,
} from './reducer.ts';

// Report sections, in report order.
export const SECTIONS = ['blockers', 'should-fix', 'pre-existing', 'smaller', 'unrated'] as const;
/**
 * A report section.
 */
export type Section = (typeof SECTIONS)[number];

/**
 * Where a finding goes in the report, and why.
 */
export interface Placement {
  severity: string | null;
  origin: string;
  cappedFrom: string | null;
  section: Section;
}

/**
 * The number a report gives a finding, by its internal key, and its section.
 */
export interface ReportNumber {
  n: number;
  finding: string;
  section: Section;
}

/**
 * A round's report as people and agents see it: findings by number, never by key.
 */
export interface PublicReport {
  findings: { n: number; section: Section }[];
  disputed: number[];
  dropped: number[];
  coverage: Coverage;
  at: string;
}

/**
 * A round as review status shows it.
 */
export interface PublicRound extends Omit<Round, 'report'> {
  report: PublicReport | null;
}

/**
 * A finding as review status shows it: no internal key, duplicates by candidate number.
 */
export interface PublicFinding extends Omit<Finding, 'id' | 'duplicateOf'> {
  duplicateOf: number | null;
}

/**
 * An escalation as review status shows it, with its finding by number.
 */
export interface PublicEscalation extends Omit<Escalation, 'finding'> {
  finding: number | null;
}

/**
 * The full review state as review status prints it, without internal keys.
 */
export interface PublicState {
  legacy: Omit<LegacyEntry, 'reviews'>[];
  round: number;
  rounds: Record<number, PublicRound>;
  findings: PublicFinding[];
  escalations: PublicEscalation[];
}

// Where a finding goes in the report, from its latest severity and origin.
// Only an introduced finding can be a blocker: a missed or pre-existing
// blocker is moved to should-fix.
/**
 * Where a finding goes in the report.
 * @param f The finding.
 * @returns Its effective severity, origin and report section.
 */
export function placement(f: Pick<Finding, 'decisions'>): Placement {
  const severity = f.decisions['finding-severity']?.at(-1)?.label ?? null;
  const origin = f.decisions['finding-origin']?.at(-1)?.label ?? 'introduced';
  const isCapped = severity === 'blocker' && origin !== 'introduced';
  const effective = isCapped ? 'should-fix' : severity;
  let section: Section;
  switch (effective) {
    case 'blocker': {
      section = 'blockers';
      break;
    }
    case 'should-fix': {
      section = origin === 'pre-existing' ? 'pre-existing' : 'should-fix';
      break;
    }
    case null: {
      section = 'unrated';
      break;
    }
    default: {
      section = 'smaller';
    }
  }
  return { severity: effective, origin, cappedFrom: isCapped ? 'blocker' : null, section };
}

// A plain comparison, so the order is the same in every locale.
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const order = (f: Finding): number => SECTIONS.indexOf(placement(f).section);

// The numbers a round's report gives its findings: in section order, then by
// file, line and candidate, after the highest number already given.
// ids are internal keys, as the report event holds them.
/**
 * Numbers a round's reported findings.
 * @param state The review state.
 * @param ids The findings' internal keys.
 * @returns Each finding's number and section, in report order.
 */
export function numberReport(
  state: Pick<ReviewState, 'findings'>,
  ids: readonly string[]
): ReportNumber[] {
  let n = Math.max(0, ...state.findings.map((f) => f.number ?? 0));
  return (
    ids
      // A report names findings its review holds.
      .map((id) => state.findings.find((f) => f.id === id) as Finding)
      .toSorted(
        (a, b) =>
          order(a) - order(b) ||
          cmp(String(a.file ?? ''), String(b.file ?? '')) ||
          (a.line ?? 0) - (b.line ?? 0) ||
          a.candidate - b.candidate
      )
      .map((f) => ({ n: ++n, finding: f.id, section: placement(f).section }))
  );
}

/**
 * A round's report as people and agents see it: numbers, never keys.
 * @param state The review state.
 * @param report The round's stored report, if it has one.
 * @returns The report with findings named by number, or null.
 */
export function publicReport(
  state: Pick<ReviewState, 'findings'>,
  report: Report | null | undefined
): PublicReport | null {
  if (!report) return null;
  const by = new Map(state.findings.map((f) => [f.id, f]));
  return {
    findings: report.numbers
      .filter((x) => report.reported.includes(x.finding))
      .map((x) => ({ n: x.n, section: x.section })),
    disputed: report.numbers.filter((x) => report.escalated.includes(x.finding)).map((x) => x.n),
    // A report drops findings its review holds.
    dropped: report.dropped.map((id) => (by.get(id) as Finding).candidate),
    coverage: report.coverage,
    at: report.at,
  };
}

/**
 * The full review state, with every finding named by its numbers. This is
 * what review status prints.
 * @param state The review state.
 * @returns A copy of the state without internal keys.
 */
export function publicState(state: ReviewState): PublicState {
  const s = structuredClone(state);
  // Internal keys in the state name findings the state holds.
  const by = new Map(state.findings.map((f) => [f.id, f]));
  const findingOf = (id: string): Finding => by.get(id) as Finding;
  return {
    ...s,
    rounds: Object.fromEntries(
      Object.entries(s.rounds).map(([k, r]) => [
        k,
        { ...r, report: publicReport(state, (state.rounds[r.round] as Round).report) },
      ])
    ),
    findings: s.findings.map(({ duplicateOf, ...rest }) => {
      const f: Omit<Finding, 'duplicateOf' | 'id'> & { id?: string } = rest;
      delete f.id;
      return { ...f, duplicateOf: duplicateOf ? findingOf(duplicateOf).candidate : null };
    }),
    escalations: s.escalations.map((x) => ({
      ...x,
      finding: x.finding ? findingOf(x.finding).number : null,
    })),
    // A v1 entry's reviews is internal, the count the round cap uses. Status
    // shows the imported entry without it, in the shape it has always had.
    legacy: s.legacy.map((entry) => {
      const l = { ...entry };
      delete l.reviews;
      return l;
    }),
  };
}
