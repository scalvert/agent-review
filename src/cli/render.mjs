// Short text output for people. Agents get JSON; a person at a terminal gets
// a few lines: where the review is, what happens next, and what needs them.
const short = (sha) => (sha ? sha.slice(0, 12) : '');
// "candidate 1", "candidates 1, 2".
const named = (word, items, separator = ', ') =>
  `${word}${items.length === 1 ? '' : 's'} ${items.join(separator)}`;

/**
 * What happens next, in words.
 * @param {any} a The next action, or null.
 * @returns {string} A short description.
 */
function action(a) {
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
      return a.do;
    }
  }
}

/**
 * A few lines on where a review is and what happens next.
 * @param {any} n The output of next().
 * @returns {string} The text.
 */
export function renderNext(n) {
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
 * @param {any[]} items The inbox.
 * @returns {string} The text.
 */
export function renderInbox(items) {
  if (items.length === 0) return 'Nothing needs you.';
  return items
    .map(
      (item) =>
        `${item.repo} ${item.key}: ${item.ask}${item.escalation ? ` (${item.escalation})` : ''}`
    )
    .join('\n');
}

/**
 * The merge eligibility outcome and its reasons.
 * @param {any} eligibility The eligibility decision.
 * @returns {string} The text.
 */
export function renderEligibility(eligibility) {
  // Name the rule only when it decided the outcome, so a blocked result does
  // not read as if the rule blocked it.
  const { provenance, outcome } = eligibility;
  const from =
    provenance.factsSource === 'github' ? '' : `; simulated from ${provenance.factsSource} facts`;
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
 * @param {number} n The size in bytes.
 * @returns {string} The size with its unit.
 */
export function bytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  while (n >= 1024 && index < units.length - 1) {
    n /= 1024;
    index += 1;
  }
  return `${index ? n.toFixed(1) : n} ${units[index]}`;
}

const directories = (n) => `${n} work ${n === 1 ? 'directory' : 'directories'}`;
const line = (verb, item) =>
  `  ${verb.padEnd(9)} ${item.repo} ${item.key}  ${bytes(item.bytes)}  ${(item.reasons ?? []).map((r) => r.message).join('; ')}`;

/**
 * What gc removed, or would remove, and why.
 * @param {any} g The gc plan or result.
 * @returns {string} The text.
 */
export function renderGc(g) {
  if (g.items.length === 0) return 'No review has a work directory.';
  const gone = g.items.filter((item) => (g.applied ? item.removed : item.removable));
  const failed = g.applied ? g.items.filter((item) => item.status === 'failed').length : 0;
  const head = g.applied
    ? `removed ${directories(gone.length)}, ${bytes(g.bytes.removed)}${failed ? `; ${failed} failed` : ''}`
    : `would remove ${directories(gone.length)}, ${bytes(g.bytes.removable)} (dry run; --apply removes them)`;
  const verb = (item) =>
    g.applied ? (item.removed ? 'removed' : item.status) : item.removable ? 'remove' : item.status;
  return [head, ...g.items.map((item) => line(verb(item), item))].join('\n');
}

// One line per work directory: its status, size and why.
/**
 * The work directories, with what gc may remove.
 * @param {any} g The gc plan.
 * @returns {string} The text.
 */
export function renderWorkdirs(g) {
  if (g.items.length === 0) return 'No review has a work directory.';
  const removable = g.items.filter((item) => item.removable);
  const head = `${directories(g.items.length)}; gc may remove ${removable.length}, ${bytes(g.bytes.removable)}`;
  return [head, ...g.items.map((item) => line(item.status, item))].join('\n');
}

/**
 * A refusal and its reasons.
 * @param {any} error The refusal.
 * @returns {string} The text.
 */
export function renderError(error) {
  const reasons = error.reasons ?? error.errors ?? [];
  return [
    `refused: ${error.message.split('\n', 1)[0]}`,
    ...reasons.map((r) => `  - ${r.path ? `${r.path}: ` : ''}${r.message}`),
  ].join('\n');
}
