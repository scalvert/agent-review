// What the review needs next, and who it is waiting on. Agents loop on
// next(); a person can use it the same way. inbox() lists only what is
// waiting on a person, with one short ask each, so nobody wades through
// every finding.
import { CATEGORIES } from '../policy/defaults.mjs';
import { publicReport } from './numbers.mjs';
import { activeRound, legacyRounds } from './review.mjs';

// A candidate as a verifier needs it: its number, what it claims and where.
const candidate = (f) => ({ candidate: f.candidate, title: f.title, file: f.file, line: f.line });
const where = (f) => `${f.file ?? 'no file'}${f.line ? `:${f.line}` : ''}`;

// Merge eligibility needs the change classified; ask for it only then.
const requiresClassification = (r) =>
  r.policy.resolved.actions?.merge?.enabled === true && !r.classification;

const pendingSlots = (r) =>
  r.plan.slots.filter((s) => r.runs[s.id]?.status !== 'ok' && !Object.hasOwn(r.gaps, s.id));

// The shape of the answer depends on its status. Inferred from JavaScript,
// that is a union where each field exists on one member only, so callers
// could not read report or action.categories. The move to TypeScript (#17)
// gives it a real type.
/**
 * What the review needs next, and who it is waiting on.
 * @param {any} state The review state.
 * @returns {any} The status, the next action, and what waits on a person.
 */
export function next(state) {
  const r = activeRound(state);
  const open = state.escalations.filter((x) => x.status === 'open' && x.round === state.round);
  const numberOf = (id) => state.findings.find((f) => f.id === id)?.number ?? null;
  const human = open.map((x) => ({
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
      action: { do: 'start', why: r.invalidated.reason },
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
            ask: `slot ${s.id} failed (${r.runs[s.id].reason}); retry it, or accept the gap`,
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
      .map((f) => ({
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
    const decide = [];
    const again = [];
    for (const f of findings) {
      const v = f.decisions['finding-verification'];
      const confirmed =
        v.every((x) => x.label === 'confirmed') &&
        Math.min(...v.map((x) => x.probability)) >= policy.thresholds.report;
      // A disputed finding goes to a person, who needs its severity and
      // origin to see what it would block. It is triaged too, in case the
      // person says it is real.
      const isDisputed = new Set(v.map((x) => x.label)).size > 1;
      if (!confirmed && !isDisputed) continue;
      const kinds = ['finding-severity', 'finding-origin', 'finding-triage'].filter(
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
  const calls = state.findings
    .filter(
      (f) =>
        f.round === r.round &&
        r.report.reported.includes(f.id) &&
        !f.disposition &&
        f.decisions['finding-triage']?.at(-1)?.label === 'needs-judgment'
    )
    .map((f) => ({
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
 * @param {{ ref: { repo: string, key: string }, state: any }[]} reviews Each review's reference and state.
 * @returns {any[]} One item per ask, with the review it belongs to.
 */
export function inbox(reviews) {
  const items = [];
  for (const { ref, state } of reviews) {
    const n = next(state);
    for (const h of n.human)
      items.push({ repo: ref.repo, key: ref.key, round: n.round ?? null, ...h });
  }
  return items;
}
