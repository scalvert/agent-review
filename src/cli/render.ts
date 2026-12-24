// Short text output for people. Agents get JSON; a person at a terminal gets
// a few lines: where the review is, what happens next, and what needs them.
import type { Eligibility } from "../core/decide/eligibility.ts";
import type { Action, FindingItem, HumanItem, Next } from "../core/workflow/next.ts";
import type { WorkdirItem } from "../core/workflow/workdirs.ts";

const short = (sha: string | undefined) => (sha ? sha.slice(0, 12) : "");
// "candidate 1", "candidates 1, 2".
const named = (word: string, items: unknown[], sep = ", ") => `${word}${items.length === 1 ? "" : "s"} ${items.join(sep)}`;

// Each action carries the fields its kind uses; see Action.
function action(a: Action | null): string {
  if (!a) return "nothing; the review is complete";
  switch (a.do) {
    case "start":
      return a.why ? `start a new round (${a.why})` : "start the review";
    case "run": {
      const slots = a.slots ?? [];
      const families = a.familiesSoFar ?? [];
      return `run ${slots.map((s) => (s.retry ? `${s.slot} (retry: ${s.lastError})` : s.slot)).join(", ")}; needs ${a.requirements?.minFamilies} model families, has ${families.length ? families.join(", ") : "none"}`;
    }
    case "advance":
      return "advance to verification";
    case "verify":
      return `verify ${named("candidate", candidates(a).map((f) => `${f.candidate} (not ${f.verifierMust.notFamily ?? f.verifierMust.notModel})`))}`;
    case "decide":
      return `decide on ${named("candidate", candidates(a).map((f) => `${f.candidate}: ${(f.kinds ?? []).map((k) => k.replace("finding-", "")).join(", ")}`), "; ")}`;
    case "classify":
      return "classify the change (review classify)";
    case "verify-again":
      return `second verifier for ${named("candidate", candidates(a).map((f) => f.candidate))}`;
    case "report":
      return "write the report";
    case "resolve":
      return `a person resolves ${(a.escalations ?? []).join(", ")}`;
    case "dispose":
      return `a person decides ${named("finding", a.findings ?? [])} (review dispose)`;
    default:
      return a.do;
  }
}

// verify, decide and verify-again list candidates; dispose lists numbers.
const candidates = (a: Action) => (a.findings ?? []) as FindingItem[];

export function renderNext(n: Next): string {
  const head = n.round ? `round ${n.round} at ${short(n.head)}, ${n.depth}` : "no round yet";
  const lines = [`${n.status} (${head})`];
  if (n.note) lines.push(`note: ${n.note}`);
  lines.push(`next: ${action(n.action)}${n.waitingOn ? ` [${n.waitingOn}]` : ""}`);
  for (const h of n.human ?? []) lines.push(`for a person: ${h.ask}${h.escalation ? ` (${h.escalation})` : ""}`);
  if (n.report) {
    const r = n.report;
    const ns = r.findings.map((f) => f.n);
    lines.push(`report: ${ns.length} reported${ns.length ? ` (${named("finding", ns)})` : ""}, ${r.dropped.length} dropped, ${r.disputed.length} disputed${r.coverage.complete ? "" : `; coverage gaps: ${r.coverage.gaps.map((g) => g.slot).join(", ")}`}`);
  }
  return lines.join("\n");
}

export function renderInbox(items: (HumanItem & { repo: string; key: string })[]): string {
  if (!items.length) return "Nothing needs you.";
  return items.map((i) => `${i.repo} ${i.key}: ${i.ask}${i.escalation ? ` (${i.escalation})` : ""}`).join("\n");
}

export function renderEligibility(e: Eligibility): string {
  // Name the rule only when it decided the outcome, so a blocked result does
  // not read as if the rule blocked it.
  const from = e.provenance.factsSource === "github" ? "" : `; simulated from ${e.provenance.factsSource} facts`;
  const lines = [`${e.outcome}${e.outcome === "eligible" && e.provenance.rule ? ` (rule ${e.provenance.rule})` : ""}${from}`];
  for (const r of e.reasons) {
    lines.push(`  ${r.effect === "blocked" ? "blocks" : "for a person"}: ${r.message}`);
    // no-rule-matches carries each rule that missed, and why.
    for (const miss of (r.rules ?? []) as { rule: string; why: string[] }[]) lines.push(`    rule ${miss.rule}: ${miss.why.join("; ")}`);
  }
  return lines.join("\n");
}

// "12.4 GB", "512 KB".
export function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${i ? n.toFixed(1) : n} ${units[i]}`;
}

// What gc and workdirs print from: a plan, or the result of applying one.
export interface GcOutput {
  applied?: boolean;
  items: (WorkdirItem & { removed?: boolean })[];
  bytes: { removable?: number; removed?: number; kept: number };
}

const dirs = (n: number) => `${n} work ${n === 1 ? "directory" : "directories"}`;
const line = (verb: string, i: WorkdirItem) => `  ${verb.padEnd(9)} ${i.repo} ${i.key}  ${bytes(i.bytes)}  ${(i.reasons ?? []).map((r) => r.message).join("; ")}`;

// An applied run counts bytes removed; a plan counts bytes removable.
export function renderGc(g: GcOutput): string {
  if (!g.items.length) return "No review has a work directory.";
  const gone = g.items.filter((i) => (g.applied ? i.removed : i.removable));
  const failed = g.applied ? g.items.filter((i) => i.status === "failed").length : 0;
  const head = g.applied
    ? `removed ${dirs(gone.length)}, ${bytes(g.bytes.removed as number)}${failed ? `; ${failed} failed` : ""}`
    : `would remove ${dirs(gone.length)}, ${bytes(g.bytes.removable as number)} (dry run; --apply removes them)`;
  const verb = (i: GcOutput["items"][number]) => (g.applied ? (i.removed ? "removed" : i.status) : i.removable ? "remove" : i.status);
  return [head, ...g.items.map((i) => line(verb(i), i))].join("\n");
}

// One line per work directory: its status, size and why.
export function renderWorkdirs(g: GcOutput): string {
  if (!g.items.length) return "No review has a work directory.";
  const removable = g.items.filter((i) => i.removable);
  const head = `${dirs(g.items.length)}; gc may remove ${removable.length}, ${bytes(g.bytes.removable as number)}`;
  return [head, ...g.items.map((i) => line(i.status, i))].join("\n");
}

// A refused step: a workflow error's reasons, or a policy error's errors.
export interface Refusal {
  message: string;
  reasons?: { message: string; path?: unknown }[];
  errors?: { message: string; path?: unknown }[];
}

export function renderError(e: Refusal): string {
  const reasons = e.reasons ?? e.errors ?? [];
  return [`refused: ${e.message.split("\n")[0]}`, ...reasons.map((r) => `  - ${r.path ? `${r.path}: ` : ""}${r.message}`)].join("\n");
}
