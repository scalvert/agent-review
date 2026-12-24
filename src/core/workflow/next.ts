// What the review needs next, and who it is waiting on. Agents loop on
// next(); a person can use it the same way. inbox() lists only what is
// waiting on a person, with one short ask each, so nobody wades through
// every finding.
import { CATEGORIES } from "../policy/defaults.ts";
import type { Category, Depth } from "../policy/defaults.ts";
import { publicReport } from "./numbers.ts";
import type { PublicReport } from "./numbers.ts";
import { activeRound, legacyRounds } from "./review.ts";
import type { Decision, Finding, Plan, ReviewState, Round } from "./reducer.ts";

// A candidate as a verifier needs it: its number, what it claims and where.
export interface CandidateItem {
  candidate: number;
  title: string;
  file: string | null;
  line: number | null;
}

// Which models may make a decision on a finding.
export interface VerifierMust {
  notFamily?: string;
  notModel?: string;
  notModels?: string[];
}

export interface FindingItem extends CandidateItem {
  author: Finding["author"];
  verifierMust: VerifierMust;
  // The decisions still missing, for do: "decide".
  kinds?: string[];
}

// One thing waiting on a person.
export interface HumanItem {
  code: string;
  ask: string;
  escalation?: string;
  slot?: string;
  finding?: number | null;
}

export type ActionName = "start" | "run" | "advance" | "verify" | "decide" | "verify-again" | "classify" | "report" | "resolve" | "dispose";

// What to do next. Each field besides do belongs to the actions that use it.
export interface Action {
  do: ActionName;
  // start, after an invalidation
  why?: string;
  // run
  slots?: { slot: string; lens: string; retry: boolean; lastError: string | null }[];
  requirements?: Plan["requirements"];
  familiesSoFar?: (string | null)[];
  // verify, decide, verify-again: candidates; dispose: finding numbers
  findings?: FindingItem[] | (number | null)[];
  // classify
  categories?: readonly Category[];
  // resolve
  escalations?: string[];
}

export type NextStatus = "not-started" | "invalidated" | "reviewing" | "verifying" | "reported" | "complete";

// The answer next() gives. Fields past status, waitingOn, action and human
// are present when the review has a round.
export interface Next {
  status: NextStatus;
  waitingOn: "agent" | "human" | null;
  action: Action | null;
  human: HumanItem[];
  round?: number;
  roundsSoFar?: number;
  head?: string;
  depth?: Depth;
  note?: string | null;
  report?: PublicReport | null;
}

const candidate = (f: Finding): CandidateItem => ({ candidate: f.candidate, title: f.title, file: f.file, line: f.line });
const where = (f: Finding) => `${f.file ?? "no file"}${f.line ? `:${f.line}` : ""}`;

// Merge eligibility needs the change classified; ask for it only then.
// Rounds from older builds have no merge settings.
const needsClassification = (r: Round) => r.policy.resolved.actions?.merge?.enabled === true && !r.classification;

const pendingSlots = (r: Round) => r.plan.slots.filter((s) => r.runs[s.id]?.status !== "ok" && !r.gaps[s.id]);

export function next(state: ReviewState): Next {
  const r = activeRound(state);
  const open = state.escalations.filter((x) => x.status === "open" && x.round === state.round);
  const numberOf = (id: string) => state.findings.find((f) => f.id === id)?.number ?? null;
  const human: HumanItem[] = open.map((x) => ({ escalation: x.id, code: x.code, ask: x.message, ...(x.finding ? { finding: numberOf(x.finding) } : {}) }));

  // Rounds so far, with imported v1 rounds, so a caller can see the round
  // cap coming. The cap itself comes from the trusted policy at start.
  const roundsSoFar = state.round + legacyRounds(state);
  if (!r) {
    return {
      status: "not-started",
      waitingOn: "agent",
      action: { do: "start" },
      roundsSoFar,
      human,
      note: state.legacy.length ? "this review has v1 history only; it has not been reviewed under a version 1 policy" : null,
    };
  }
  if (r.status === "invalidated") {
    return { status: "invalidated", round: r.round, roundsSoFar, waitingOn: "agent", action: { do: "start", why: (r.invalidated as NonNullable<Round["invalidated"]>).reason }, human: [] };
  }
  const base = { round: r.round, head: r.binding.head, depth: r.depth.depth };

  if (r.status === "reviewing") {
    const pending = pendingSlots(r);
    if (pending.length) {
      const failed = pending.filter((s) => r.runs[s.id]);
      return {
        status: "reviewing",
        ...base,
        waitingOn: "agent",
        action: {
          do: "run",
          slots: pending.map((s) => ({ slot: s.id, lens: s.lens, retry: Boolean(r.runs[s.id]), lastError: r.runs[s.id]?.reason ?? null })),
          requirements: r.plan.requirements,
          familiesSoFar: [...new Set(Object.values(r.runs).filter((x) => x.status === "ok").map((x) => x.family))],
        },
        human: [...human, ...failed.map((s) => ({ slot: s.id, code: "run-failed", ask: `slot ${s.id} failed (${r.runs[s.id]?.reason}); retry it, or accept the gap` }))],
      };
    }
    return { status: "reviewing", ...base, waitingOn: "agent", action: { do: "advance" }, human };
  }

  if (r.status === "verifying") {
    const findings = state.findings.filter((f) => f.round === r.round && !f.duplicateOf);
    const policy = r.policy.resolved;
    const verify = findings
      .filter((f) => !(f.decisions["finding-verification"] ?? []).length)
      .map((f) => ({
        ...candidate(f),
        author: f.author,
        verifierMust: policy.independence.verifier === "family" ? { notFamily: f.author.family } : { notModel: f.author.model },
      }));
    if (verify.length) return { status: "verifying", ...base, waitingOn: "agent", action: { do: "verify", findings: verify }, human };
    const decide = [];
    const again = [];
    for (const f of findings) {
      // Every finding has a verification by now: verify came first.
      const v = f.decisions["finding-verification"] as Decision[];
      const confirmed = v.every((x) => x.label === "confirmed") && Math.min(...v.map((x) => x.probability)) >= policy.thresholds.report;
      // A disputed finding goes to a person, who needs its severity and
      // origin to see what it would block. It is triaged too, in case the
      // person says it is real.
      const disputed = new Set(v.map((x) => x.label)).size > 1;
      if (!confirmed && !disputed) continue;
      const kinds = ["finding-severity", "finding-origin", "finding-triage"].filter((k) => !f.decisions[k]?.length);
      if (kinds.length) decide.push({ ...candidate(f), kinds, author: f.author, verifierMust: policy.independence.verifier === "family" ? { notFamily: f.author.family } : { notModel: f.author.model } });
      if (disputed) continue;
      if (f.decisions["finding-severity"]?.at(-1)?.label === "blocker" && policy.independence.secondVerifierForBlockers && new Set(v.map((x) => x.verifier.model)).size < 2) {
        again.push({ ...candidate(f), author: f.author, verifierMust: { notModels: [f.author.model, ...v.map((x) => x.verifier.model)], ...(policy.independence.verifier === "family" ? { notFamily: f.author.family } : {}) } });
      }
    }
    if (decide.length) return { status: "verifying", ...base, waitingOn: "agent", action: { do: "decide", findings: decide }, human };
    if (again.length) return { status: "verifying", ...base, waitingOn: "agent", action: { do: "verify-again", findings: again }, human };
    if (needsClassification(r)) return { status: "verifying", ...base, waitingOn: "agent", action: { do: "classify", categories: CATEGORIES }, human };
    return { status: "verifying", ...base, waitingOn: "agent", action: { do: "report" }, human };
  }

  // reported: the review is done once no escalation is open. Judgment calls
  // on reported findings still wait on a person, and are listed for them.
  const calls = state.findings
    .filter((f) => f.round === r.round && r.report?.reported.includes(f.id) && !f.disposition && f.decisions["finding-triage"]?.at(-1)?.label === "needs-judgment")
    .map((f) => ({ finding: f.number, code: "needs-judgment", ask: `finding ${f.number}, ${f.title} (${where(f)}), needs your call` }));
  const report = publicReport(state, r.report);
  if (open.length) return { status: "reported", ...base, waitingOn: "human", action: { do: "resolve", escalations: open.map((x) => x.id) }, human: [...human, ...calls], report };
  if (needsClassification(r)) return { status: "complete", ...base, waitingOn: "agent", action: { do: "classify", categories: CATEGORIES }, human: calls, report };
  return { status: "complete", ...base, waitingOn: calls.length ? "human" : null, action: calls.length ? { do: "dispose", findings: calls.map((c) => c.finding) } : null, human: calls, report };
}

// reviews: [{ ref: { repo, key }, state }]
export function inbox(reviews: { ref: { repo: string; key: string }; state: ReviewState }[]): (HumanItem & { repo: string; key: string; round: number | null })[] {
  const items: (HumanItem & { repo: string; key: string; round: number | null })[] = [];
  for (const { ref, state } of reviews) {
    const n = next(state);
    for (const h of n.human) items.push({ repo: ref.repo, key: ref.key, round: n.round ?? null, ...h });
  }
  return items;
}
