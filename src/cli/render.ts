// Short text output for people. Agents get JSON; a person at a terminal gets
// a few lines: where the review is, what happens next, and what needs them.
import { type Eligibility, isFetchedSource } from '../core/decide/eligibility.ts';
import type { InboxItem, Next, NextAction } from '../core/workflow/next.ts';
import type { GcItem, GcPlan, GcResult, WorkdirAssessment } from '../core/workflow/workdirs.ts';

/**
 * What gc printed: a dry run's plan, or what an applied run did.
 */
export type GcOutput =
  ({ applied: false } & GcPlan) | ({ applied: true; actor: string | null } & GcResult);

/**
 * A refusal: a workflow, policy or store error, or a failed command's own.
 */
export interface Refusal {
  message: string;
  reasons?: { path?: string | undefined; message?: string | undefined }[] | undefined;
  errors?: { path?: string | undefined; message?: string | undefined }[] | undefined;
}

const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 12) : '');
// "candidate 1", "candidates 1, 2".
const named = (word: string, items: readonly unknown[], separator = ', '): string =>
  `${word}${items.length === 1 ? '' : 's'} ${items.join(separator)}`;

/**
 * What happens next, in words.
 * @param a The next action, or null.
 * @returns A short description.
 */
function action(a: NextAction | null): string {
  if (!a) return 'nothing; the review is complete';
  switch (a.do) {
    case 'start': {
      return a.why ? `start a new round (${a.why})` : 'start the review';
    }
    case 'run': {
      return `run ${a.slots.map((s) => (s.retry ? `${s.slot} (retry: ${s.lastError})` : s.slot)).join(', ')}; needs ${a.requirements.minFamilies} model families, has ${a.familiesSoFar.length > 0 ? a.familiesSoFar.join(', ') : 'none'}`;
    }
    case 'advance': {
      return 'advance to verification';
    }
    case 'verify': {
      return `verify ${named(
        'candidate',
        a.findings.map(
          (f) => `${f.candidate} (not ${f.verifierMust.notFamily ?? f.verifierMust.notModel})`
        )
      )}`;
    }
    case 'decide': {
      return `decide on ${named(
        'candidate',
        a.findings.map(
          (f) => `${f.candidate}: ${f.kinds.map((k) => k.replace('finding-', '')).join(', ')}`
        ),
        '; '
      )}`;
    }
    case 'classify': {
      return 'classify the change (review classify)';
    }
    case 'verify-again': {
      return `second verifier for ${named(
        'candidate',
        a.findings.map((f) => f.candidate)
      )}`;
    }
    case 'report': {
      return 'write the report';
    }
    case 'resolve': {
      return `a person resolves ${a.escalations.join(', ')}`;
    }
    case 'dispose': {
      return `a person decides ${named('finding', a.findings)} (review dispose)`;
    }
    default: {
      // An action this build does not know is named as it is.
      const other: { do: string } = a;
      return other.do;
    }
  }
}

/**
 * A few lines on where a review is and what happens next.
 * @param n The output of next().
 * @returns The text.
 */
export function renderNext(n: Next): string {
  const head = n.round ? `round ${n.round} at ${short(n.head)}, ${n.depth}` : 'no round yet';
  const lines = [`${n.status} (${head})`];
  if (n.note) lines.push(`note: ${n.note}`);
  lines.push(`next: ${action(n.action)}${n.waitingOn ? ` [${n.waitingOn}]` : ''}`);
  const human = n.human ?? [];
  for (const h of human)
    lines.push(`for a person: ${h.ask}${h.escalation ? ` (${h.escalation})` : ''}`);
  if (n.report) {
    const r = n.report;
    const ns = r.findings.map((f) => f.n);
    lines.push(
      `report: ${ns.length} reported${ns.length > 0 ? ` (${named('finding', ns)})` : ''}, ${r.dropped.length} dropped, ${r.disputed.length} disputed${r.coverage.complete ? '' : `; coverage gaps: ${r.coverage.gaps.map((g) => g.slot).join(', ')}`}`
    );
  }
  return lines.join('\n');
}

/**
 * One line per review that needs a person.
 * @param items The inbox.
 * @returns The text.
 */
export function renderInbox(items: InboxItem[]): string {
  return items.length === 0
    ? 'Nothing needs you.'
    : items
        .map(
          (item) =>
            `${item.repo} ${item.key}: ${item.ask}${item.escalation ? ` (${item.escalation})` : ''}`
        )
        .join('\n');
}

/**
 * The merge eligibility outcome and its reasons.
 * @param eligibility The eligibility decision.
 * @returns The text.
 */
export function renderEligibility(eligibility: Eligibility): string {
  // Name the rule only when it decided the outcome, so a blocked result does
  // not read as if the rule blocked it.
  const { provenance, outcome } = eligibility;
  const from = isFetchedSource(provenance.factsSource)
    ? ''
    : `; simulated from ${provenance.factsSource} facts`;
  const lines = [
    `${outcome}${outcome === 'eligible' && provenance.rule ? ` (rule ${provenance.rule})` : ''}${from}`,
  ];
  for (const r of eligibility.reasons) {
    lines.push(`  ${r.effect === 'blocked' ? 'blocks' : 'for a person'}: ${r.message}`);
    const misses = r.rules ?? [];
    for (const miss of misses) lines.push(`    rule ${miss.rule}: ${miss.why.join('; ')}`);
  }
  return lines.join('\n');
}

// "12.4 GB", "512 KB".
/**
 * A size in bytes, in the largest unit under 1024.
 * @param n The size in bytes.
 * @returns The size with its unit.
 */
export function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  while (n >= 1024 && index < units.length - 1) {
    n /= 1024;
    index += 1;
  }
  return `${index ? n.toFixed(1) : n} ${units[index]}`;
}

const directories = (n: number): string => `${n} work ${n === 1 ? 'directory' : 'directories'}`;
const line = (
  verb: string,
  item: Pick<WorkdirAssessment, 'repo' | 'key' | 'bytes' | 'reasons'>
): string =>
  `  ${verb.padEnd(9)} ${item.repo} ${item.key}  ${bytes(item.bytes)}  ${(item.reasons ?? []).map((r) => r.message).join('; ')}`;
// What gc did with a work directory, or would do.
const appliedVerb = (item: GcItem): string => (item.removed ? 'removed' : item.status);
const plannedVerb = (item: WorkdirAssessment): string => (item.removable ? 'remove' : item.status);

/**
 * What gc removed, or would remove, and why.
 * @param g The gc plan or result.
 * @returns The text.
 */
export function renderGc(g: GcOutput): string {
  if (g.items.length === 0) return 'No review has a work directory.';
  if (g.applied) {
    const gone = g.items.filter((item) => item.removed);
    const failed = g.items.filter((item) => item.status === 'failed').length;
    const head = `removed ${directories(gone.length)}, ${bytes(g.bytes.removed)}${failed ? `; ${failed} failed` : ''}`;
    return [head, ...g.items.map((item) => line(appliedVerb(item), item))].join('\n');
  }
  const gone = g.items.filter((item) => item.removable);
  const head = `would remove ${directories(gone.length)}, ${bytes(g.bytes.removable)} (dry run; --apply removes them)`;
  return [head, ...g.items.map((item) => line(plannedVerb(item), item))].join('\n');
}

// One line per work directory: its status, size and why.
/**
 * The work directories, with what gc may remove.
 * @param g The gc plan.
 * @returns The text.
 */
export function renderWorkdirs(g: GcPlan): string {
  if (g.items.length === 0) return 'No review has a work directory.';
  const removable = g.items.filter((item) => item.removable);
  const head = `${directories(g.items.length)}; gc may remove ${removable.length}, ${bytes(g.bytes.removable)}`;
  return [head, ...g.items.map((item) => line(item.status, item))].join('\n');
}

/**
 * A refusal and its reasons.
 * @param error The refusal.
 * @returns The text.
 */
export function renderError(error: Refusal): string {
  const reasons = error.reasons ?? error.errors ?? [];
  return [
    `refused: ${error.message.split('\n', 1)[0]}`,
    ...reasons.map((r) => `  - ${r.path ? `${r.path}: ` : ''}${r.message}`),
  ].join('\n');
}
